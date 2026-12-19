import { createStandardOperatorRouter, StandardRailOperator } from "../standardRail/operator.js";
import express, { type Express } from "express";
import { base, baseSepolia } from "viem/chains";
import type { Config } from "../config.js";
import type { Pool } from "../db/pool.js";
import type { McpWiring } from "../mcp/httpTransport.js";
import type { ApplicationLifecycle } from "../runtime/applicationLifecycle.js";
import { CachedMarketplaceChainReader } from "../marketplace/cachedReader.js";
import { ViemMarketplaceChainReader } from "../marketplace/reader.js";
import { createMarketplaceRouter } from "../marketplace/routes.js";
import { fetchProviderCardJson } from "../serviceRegistration/cardFetch.js";
import { ViemRegistrationEvidenceVerifier } from "../serviceRegistration/evidence.js";
import { withRequestClientKey } from "../mcp/requestContext.js";
import { OwnerSwapService } from "../serviceRegistration/ownerSwaps.js";
import { createProviderApprovalRouter } from "../providerApprovals/routes.js";
import { ProviderApprovalService } from "../providerApprovals/service.js";
import { createServiceRegistrationRouter } from "../serviceRegistration/routes.js";
import { ServiceRegistrationService } from "../serviceRegistration/service.js";
import { ServiceRegistrationStore } from "../serviceRegistration/store.js";
import { CdpStandardFacilitator } from "../standardRail/facilitator.js";
import { StandardChainEvidence } from "../standardRail/evidence.js";
import { OfacSanctionsList, type SanctionsListStatus } from "../standardRail/sanctionsList.js";
import type { StandardRailConfig } from "../standardRail/config.js";
import { PostgresFacilitatorNonceLock } from "../standardRail/facilitatorNonceLock.js";
import { createStandardRailMcp } from "../standardRail/mcp.js";
import { createStandardMetaRouter } from "../standardRail/meta.js";
import { createStandardRailRouter } from "../standardRail/routes.js";
import { StandardRailService } from "../standardRail/service.js";
import { logErrorWithId } from "../util/errorWrap.js";
import { sendBodyParserError } from "./bodyErrors.js";
import { installEdgeBoundary } from "./edgeBoundary.js";
import { configureMiddleware } from "./middleware.js";

interface RateLimitStore {
  consumeRateLimitBucket(
    key: string,
    windowMs: number,
  ): Promise<{ count: number; resetAt: Date }>;
}

export interface StandardGatewayHttpOptions {
  config: Config;
  pool: Pool;
  federationPermitPool?: Pool;
  /** Holds session advisory locks across settlement work; defaults to `pool`. */
  lockPool?: Pool;
  lifecycle: ApplicationLifecycle;
  standardRailConfig: StandardRailConfig;
  rateLimitStore: RateLimitStore;
  a2aFetch?: typeof fetch;
  /** Reaches OFAC for the sanctions list; tests answer with a fixture. */
  sanctionsListFetch?: typeof fetch;
}

function requireStandardJson(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): void {
  if (req.method !== "POST" && req.method !== "PUT") {
    next();
    return;
  }
  const mediaType = req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const encoding = req.header("content-encoding")?.trim().toLowerCase();
  if (mediaType !== "application/json" || (encoding && encoding !== "identity")) {
    res.status(415).json({
      error: {
        code: "STANDARD_JSON_REQUIRED",
        message: "Standard-rail requests require uncompressed application/json.",
      },
    });
    return;
  }
  next();
}

export async function createStandardGatewayHttp(
  options: StandardGatewayHttpOptions,
): Promise<{
  app: Express;
  mcp: McpWiring | null;
  standardRailStart: () => void;
  standardRailStop: () => Promise<void>;
  /** Loads the OFAC sanctions list before the gateway serves; never throws. */
  warmSanctionsList: (timeoutMs: number) => Promise<SanctionsListStatus>;
}> {
  const app = express();
  // The edge boundary decides who the client is before anything reads it:
  // every route then sees that client key through the request context.
  installEdgeBoundary(app, options.config);
  app.use((req, _res, next) => withRequestClientKey(req, () => next()));
  app.use(requireStandardJson);
  configureMiddleware(app, options.rateLimitStore, options.config, options.standardRailConfig);
  app.use((req, res, next) => {
    if (
      options.lifecycle.isStopping() &&
      req.path !== "/health/live" &&
      req.path !== "/health/ready"
    ) {
      res.status(503).json({
        error: { code: "SHUTTING_DOWN", message: "Gateway is shutting down." },
      });
      return;
    }
    next();
  });
  const facilitator = new CdpStandardFacilitator(options.standardRailConfig);
  const chain = options.config.chainId === 8453 ? base : baseSepolia;
  const lockPool = options.lockPool ?? options.pool;
  const nonceLock = new PostgresFacilitatorNonceLock(
    lockPool,
    chain.id,
    options.standardRailConfig.signers.sender.address,
  );
  const sanctionsList = new OfacSanctionsList({
    pool: options.pool,
    url: options.standardRailConfig.sanctionsList.url,
    refreshIntervalMs: options.standardRailConfig.sanctionsList.refreshIntervalMs,
    maxAgeMs: options.standardRailConfig.sanctionsList.maxAgeMs,
    ...(options.sanctionsListFetch ? { fetch: options.sanctionsListFetch } : {}),
  });
  const evidence = new StandardChainEvidence(
    options.standardRailConfig,
    chain,
    nonceLock,
    sanctionsList,
  );
  const liveMarketplace = new ViemMarketplaceChainReader(
    options.config,
    options.standardRailConfig.evidenceRpcUrls,
    chain,
  );
  // Stale registry data is suitable for discovery, never for provider
  // authority, activation, or renewing the purchase-freshness fence.
  const publicMarketplace = new CachedMarketplaceChainReader(liveMarketplace);
  // The registration store IS the catalog now: it must exist before the
  // standard rail so checkout can assemble listings from it, and its refresh
  // loop runs unconditionally to keep the §10 purchase fence satisfiable.
  const registrationStore = new ServiceRegistrationStore(options.pool);
  const registrationService = new ServiceRegistrationService(
    options.config,
    options.standardRailConfig,
    registrationStore,
    liveMarketplace,
    new ViemRegistrationEvidenceVerifier(
      options.config,
      options.standardRailConfig,
      chain,
      liveMarketplace,
    ),
    (url) => fetchProviderCardJson(url, options.a2aFetch ?? fetch),
    publicMarketplace,
  );
  const standardRail = new StandardRailService(
    options.config,
    options.standardRailConfig,
    options.pool,
    facilitator,
    evidence,
    registrationStore,
    (record) => registrationService.refreshRegistration(record),
    options.a2aFetch,
    options.federationPermitPool,
    lockPool,
  );
  await standardRail.initialize();
  // Hosted provider approvals (docs/provider-approvals.md): on activation of
  // a hosted registration, on a one-minute sweep, and by the operator. The
  // admission report is read through the same bounded, origin-pinned GET as
  // provider cards.
  const providerApprovals = new ProviderApprovalService({
    config: options.config,
    railConfig: options.standardRailConfig,
    registrations: registrationStore,
    approvals: standardRail.providerApprovals,
    loadJson: (url) => fetchProviderCardJson(url, options.a2aFetch ?? fetch),
  });
  registrationService.onActivated((record) => providerApprovals.activated(record));
  if (options.config.dynamicServiceRegistrationEnabled) {
    app.use(createServiceRegistrationRouter({
      config: options.config,
      service: registrationService,
      ownerSwaps: new OwnerSwapService({
        config: options.config,
        railConfig: options.standardRailConfig,
        pool: options.pool,
        marketplace: liveMarketplace,
        screen: (payer) => evidence.assertNotSanctioned(
          options.standardRailConfig.screeningPolicy.sanctionsOracle,
          options.standardRailConfig.screeningPolicy.sanctionsOracleRuntimeCodeHash,
          [payer],
        ),
      }),
    }));
  }
  app.use(createProviderApprovalRouter({
    service: providerApprovals,
    operatorToken: options.config.catalogOperatorToken,
  }));
  app.use(createStandardMetaRouter({
    config: options.config,
    pool: options.pool,
    lifecycle: options.lifecycle,
    service: standardRail,
    railConfig: options.standardRailConfig,
  }));
  app.use(createMarketplaceRouter(publicMarketplace));
  app.use(createStandardRailRouter(standardRail, options.config.publicUrl));
  if (options.config.catalogOperatorToken) {
    app.use(createStandardOperatorRouter(new StandardRailOperator(
      options.pool,
      (id) => standardRail.reconcileReputationForRetry(id),
      (order, listing, dispatchHash) => standardRail.providerStatusForRevival(order, listing, dispatchHash),
      (orderId, listing, dispatchHash) => standardRail.providerHeldDispatch(orderId, listing, dispatchHash),
    ), options.config.catalogOperatorToken, standardRail.reviewRecovery));
  }
  const mcp = options.config.mcpEnabled
    ? await createStandardRailMcp(app, options.config)
    : null;
  app.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(error);
    if (sendBodyParserError(error, res)) return;
    const correlationId = logErrorWithId("http.request", error);
    res.status(500).json({
      error: { code: "INTERNAL_ERROR", message: "Internal server error", correlationId },
    });
  });
  return {
    app,
    mcp,
    warmSanctionsList: async (timeoutMs) => {
      await sanctionsList.warm(timeoutMs);
      return sanctionsList.status();
    },
    standardRailStart: () => {
      if (options.lifecycle.isStopping()) return;
      sanctionsList.start();
      standardRail.startBackground();
      registrationService.start();
      providerApprovals.start();
    },
    standardRailStop: async () => {
      sanctionsList.stop();
      await providerApprovals.stop();
      await registrationService.stop();
      await standardRail.stop();
    },
  };
}
