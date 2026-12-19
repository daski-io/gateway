import { parseSaleRequest, parseSaleScope } from "./releaseSales.js";
import { parseSalesOutageEnd, parseSalesOutageStart } from "./salesOutage.js";
import { RetirementBlocked } from "./releaseRetirements.js";
import { EAS_PROFILE_IDS } from "./easProfiles.js";
import { timingSafeEqual } from "node:crypto";
import { Router, type Request, type Response } from "express";
import type { Config } from "../config.js";
import type { Pool } from "../db/pool.js";
import type { ApplicationLifecycle } from "../runtime/applicationLifecycle.js";
import { GATEWAY_COMMIT, GATEWAY_SOURCE_SHA, GATEWAY_VERSION } from "../version.js";
import { PINNED_BUYER_CLI, PINNED_SIGNER_CLIS } from "./buyerCli.js";
import type { StandardRailConfig } from "./config.js";
import { CONFIRMATION_ATTESTATION_CAP, CONFIRMATION_SUBMISSION_MODES } from "./confirmations.js";
import type { StandardRailService } from "./service.js";
import type { PublicChainMetadataV3 } from "./types.js";
import { SKILL_FILES } from "./skills.js";
import {
  ACTIVITY_MAX_LIMIT,
  activityLimit,
  activityProjection,
} from "./activityProjection.js";

// Public projections are refreshed in the background, so a short shared
// cache costs consumers nothing in freshness and lets browsers, the website,
// and any CDN revalidate cheaply against the ETag express derives.
const PUBLIC_PROJECTION_CACHE_CONTROL = "public, max-age=30, stale-while-revalidate=300";
/** When the reputation projection behind the response was last refreshed. */
export const PROJECTION_REFRESHED_AT_HEADER = "DASKI-PROJECTION-REFRESHED-AT";

function publicProjectionHeaders(res: Response, refreshedAt: Date | null): void {
  res.setHeader("Cache-Control", PUBLIC_PROJECTION_CACHE_CONTROL);
  res.vary("Accept-Encoding");
  if (refreshedAt) res.setHeader(PROJECTION_REFRESHED_AT_HEADER, refreshedAt.toISOString());
}

function operatorAuthorized(req: Request, token: string | null): boolean {
  if (!token) return false;
  const header = req.header("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return false;
  const presented = Buffer.from(header.slice("Bearer ".length).trim(), "utf8");
  const wanted = Buffer.from(token, "utf8");
  return presented.length === wanted.length && timingSafeEqual(presented, wanted);
}

const PUBLIC_RELAYER_FIELDS = new Set(["chainId", "address"]);

function publicOperations(
  observed: Record<string, unknown>,
): Record<string, unknown> {
  const reputation = observed.reputation;
  if (!reputation || typeof reputation !== "object") return observed;
  const { relayer, ...counters } = reputation as Record<string, unknown>;
  const publicRelayer = relayer && typeof relayer === "object"
    ? Object.fromEntries(Object.entries(relayer as Record<string, unknown>)
      .filter(([key]) => PUBLIC_RELAYER_FIELDS.has(key)))
    : null;
  return { ...observed, reputation: { ...counters, relayer: publicRelayer } };
}

function chainContracts(args: {
  config: Config;
  railConfig: StandardRailConfig;
}): PublicChainMetadataV3["contracts"] {
  return {
    identityRegistry: args.config.marketplaceContracts.identityRegistry,
    agentIndex: args.config.marketplaceContracts.agentIndex,
    providerRegistry: args.config.marketplaceContracts.providerRegistry,
    serviceRegistry: args.config.marketplaceContracts.serviceRegistry,
    validationRegistry: args.config.marketplaceContracts.validationRegistry,
    reputationStorage: args.config.marketplaceContracts.reputationStorage,
    eas: args.railConfig.easAddress,
    usdc: args.config.usdc.address,
  };
}

export function createStandardMetaRouter(args: {
  config: Config;
  pool: Pool;
  lifecycle: ApplicationLifecycle;
  service: StandardRailService;
  railConfig: StandardRailConfig;
}): Router {
  const router = Router();
  router.get("/health/live", async (_req, res) => {
    const ready = !args.lifecycle.isStopping() && await args.service.commerceReadiness();
    res.status(ready ? 200 : 503).json({
      status: ready ? "alive" : "unready", version: GATEWAY_VERSION, commit: GATEWAY_COMMIT,
      network: args.config.x402Network, chainId: args.config.chainId,
      deploymentId: process.env.RAILWAY_DEPLOYMENT_ID ?? null,
    });
  });
  router.get("/internal/release/v1/capabilities", async (req, res, next) => {
    if (!operatorAuthorized(req, args.config.catalogOperatorToken)) {
      res.status(401).json({ error: { code: "OPERATOR_UNAUTHORIZED" } });
      return;
    }
    try { res.setHeader("Cache-Control", "no-store"); res.json(await args.service.releaseCapabilities()); }
    catch (error) { next(error); }
  });
  router.post("/internal/release/v1/asset-action-target", async (req, res, next) => {
    if (!operatorAuthorized(req, args.config.catalogOperatorToken)) {
      res.status(401).json({ error: { code: "OPERATOR_UNAUTHORIZED" } }); return;
    }
    try { res.setHeader("Cache-Control", "no-store"); res.json(await args.service.setAssetActionTarget(req.body)); }
    catch (error) {
      if (error instanceof Error && /^(INVALID_ASSET|ASSET_)/.test(error.message)) {
        res.status(error.message.startsWith("INVALID_") ? 400 : 409).json({ error: { code: error.message } }); return;
      }
      next(error);
    }
  });
  router.get("/internal/release/v1/asset-action-target", async (req, res, next) => {
    if (!operatorAuthorized(req, args.config.catalogOperatorToken)) {
      res.status(401).json({ error: { code: "OPERATOR_UNAUTHORIZED" } }); return;
    }
    if (typeof req.query.providerAgentId !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(req.query.providerAgentId)) {
      res.status(400).json({ error: { code: "INVALID_RELEASE_SCOPE" } }); return;
    }
    try { res.setHeader("Cache-Control", "no-store"); res.json(await args.service.assetActionTargetStatus(req.query.providerAgentId)); }
    catch (error) { next(error); }
  });
  router.post("/internal/release/v1/sales", async (req, res, next) => {
    if (!operatorAuthorized(req, args.config.catalogOperatorToken)) {
      res.status(401).json({ error: { code: "OPERATOR_UNAUTHORIZED" } }); return;
    }
    try { res.setHeader("Cache-Control", "no-store"); res.json(await args.service.releaseSales.set(parseSaleRequest(req.body))); }
    catch (error) {
      if (error instanceof Error && /^(INVALID_|SALE_)/.test(error.message)) {
        res.status(error.message.startsWith("INVALID_") ? 400 : 409).json({ error: { code: error.message } }); return;
      }
      next(error);
    }
  });
  router.get("/internal/release/v1/sales", async (req, res, next) => {
    if (!operatorAuthorized(req, args.config.catalogOperatorToken)) {
      res.status(401).json({ error: { code: "OPERATOR_UNAUTHORIZED" } }); return;
    }
    try { res.setHeader("Cache-Control", "no-store"); res.json(await args.service.releaseSales.state(parseSaleScope(req.query))); }
    catch (error) { next(error); }
  });
  // The sales outage: POST starts or extends it, DELETE ends it, GET reads it.
  router.all("/internal/release/v1/sales-outage", async (req, res, next) => {
    if (!["GET", "POST", "DELETE"].includes(req.method)) { next(); return; }
    if (!operatorAuthorized(req, args.config.catalogOperatorToken)) {
      res.status(401).json({ error: { code: "OPERATOR_UNAUTHORIZED" } }); return;
    }
    try {
      res.setHeader("Cache-Control", "no-store");
      const outage = args.service.salesOutage;
      res.json(req.method === "POST" ? await outage.start(parseSalesOutageStart(req.body))
        : req.method === "DELETE" ? await outage.end(parseSalesOutageEnd(req.body))
          : await outage.operatorState());
    } catch (error) {
      if (error instanceof Error && error.message === "INVALID_SALES_OUTAGE_REQUEST") {
        res.status(400).json({ error: { code: error.message } }); return;
      }
      next(error);
    }
  });
  // Unauthenticated and unthrottled like liveness: one shared database read
  // per replica a second serves every caller.
  router.get("/public/v1/status", async (_req, res, next) => {
    try {
      const status = await args.service.salesOutage.publicStatus();
      res.setHeader("Cache-Control", "max-age=5");
      res.json(status);
    } catch (error) {
      res.setHeader("Cache-Control", "no-store");
      next(error);
    }
  });
  for (const method of ["get", "post"] as const) {
    router[method]("/internal/release/v1/retirements", async (req, res, next) => {
      if (!operatorAuthorized(req, args.config.catalogOperatorToken)) {
        res.status(401).json({ error: { code: "OPERATOR_UNAUTHORIZED" } }); return;
      }
      try {
        res.setHeader("Cache-Control", "no-store");
        res.json(await (method === "get" ? args.service.releaseRetirements.state(req.query)
          : args.service.releaseRetirements.retire(req.body)));
      } catch (error) {
        if (error instanceof RetirementBlocked) {
          res.status(409).json({ scope: error.scope, retired: false, blockers: error.blockers,
            error: { code: "RETIREMENT_BLOCKED" } }); return;
        }
        if (error instanceof Error && /^(INVALID_RETIREMENT|RETIREMENT_|CONTRACT_RETIRED)/.test(error.message)) {
          res.status(error.message.startsWith("INVALID_") ? 400 : 409).json({ error: { code: error.message } }); return;
        }
        next(error);
      }
    });
  }
  router.get("/health/ready", async (req, res) => {
    const databaseReady = await args.pool.query("SELECT 1").then(() => true, () => false);
    const dependenciesReady = args.service.areDependenciesReady();
    const observed = databaseReady ? await args.service.operationalHealth().catch(() => null) : null;
    const operator = operatorAuthorized(req, args.config.catalogOperatorToken);
    // An outage is deliberate: it is reported, never a readiness failure.
    const sales = databaseReady
      ? await (operator ? args.service.salesOutage.operatorState() : args.service.salesOutage.publicStatus())
        .catch(() => null)
      : null;
    // Relayer balance and nonces stay with the operator: on the public
    // surface they let anyone time a sponsorship drain or spot under-funding.
    const operations = observed === null
      ? null
      : operator
        ? observed
        : publicOperations(observed);
    // Each role's backend and health; addresses only for the operator, as
    // the public surface names only the relayer.
    const signers = args.service.signerStatuses().map((signer) => operator ? signer
      : { role: signer.role, backend: signer.backend, status: signer.status });
    const signersReady = signers.every((signer) => signer.status === "healthy");
    // Read live: a list that went stale since the last dependency check
    // refuses every purchase, so it is not ready either.
    const sanctionsList = args.service.screeningListStatus();
    const sanctionsListReady = sanctionsList.state === "ready" || sanctionsList.state === "aging";
    const ready = databaseReady && dependenciesReady && signersReady && sanctionsListReady &&
      !args.lifecycle.isStopping();
    res.status(ready ? 200 : 503).json({
      status: ready ? "ready" : "unready",
      version: GATEWAY_VERSION,
      commit: GATEWAY_COMMIT,
      network: args.config.x402Network, chainId: args.config.chainId,
      deploymentId: process.env.RAILWAY_DEPLOYMENT_ID ?? null,
      ...(GATEWAY_SOURCE_SHA ? { sourceSha: GATEWAY_SOURCE_SHA } : {}),
      rail: "standard-exact-evm",
      railProfileHash: args.service.railProfileHash,
      dependencies: {
        database: databaseReady ? "ready" : "unready",
        // The signed rail no longer closes admission at a date; the field
        // stays for readers of this shape.
        admission: "ready",
        standardRail: dependenciesReady ? "ready" : "unready",
        signers: signersReady ? "ready" : "unready",
        sanctionsList: sanctionsListReady ? "ready" : "unready",
      },
      signers,
      operations,
      sales,
      // The OFAC list screened beside the oracle: its publish date and when
      // OFAC last confirmed it (docs/sanctions-screening.md).
      screening: { sanctionsList },
    });
  });
  router.get("/.well-known/daski-chain.json", async (_req, res, next) => {
    try {
      const metadata: PublicChainMetadataV3 = {
        version: 3,
        outcomeSchemaVersion: 1,
        chainId: args.config.chainId,
        network: args.config.network,
        paymentRail: {
          scheme: "exact",
          network: args.config.x402Network,
          asset: args.config.usdc.address,
          transferMethod: "eip3009",
          activeRailProfileHash: args.service.railProfileHash,
          activeRailProfileUrl:
            `${args.config.publicUrl}/public/v2/artifacts/${args.service.railProfileHash}`,
        },
        contracts: chainContracts(args),
        outcomes: await args.service.publicOutcomes(),
      };
      publicProjectionHeaders(res, args.service.publicProjectionRefreshedAt());
      res.json(metadata);
    } catch (error) { next(error); }
  });
  // The rows the marketplace activity page renders, without the per-outcome
  // reputation blocks the chain document repeats: same projection, same
  // caching, a fraction of the bytes.
  router.get("/public/v3/activity", async (req, res, next) => {
    try {
      const limit = activityLimit(req.query.limit);
      if (limit === null) {
        res.status(400).json({
          error: {
            code: "INVALID_LIMIT",
            message: `limit must be an integer from 1 to ${ACTIVITY_MAX_LIMIT}.`,
          },
        });
        return;
      }
      const refreshedAt = args.service.publicProjectionRefreshedAt();
      const projection = activityProjection({
        outcomes: await args.service.publicOutcomes(),
        network: args.config.network,
        chainId: args.config.chainId,
        contracts: chainContracts(args),
        generatedAt: refreshedAt ?? new Date(),
        limit,
      });
      publicProjectionHeaders(res, refreshedAt);
      res.json(projection);
    } catch (error) { next(error); }
  });
  router.get("/.well-known/mcp.json", (_req, res) => {
    res.json({
      name: "daski-gateway",
      version: GATEWAY_VERSION,
      description: "Daski outcome marketplace over standard x402 Exact-EVM.",
      transport: { type: "streamable-http", url: `${args.config.docsUrl}/mcp` },
      tools: [
        "daski_list_providers",
        "daski_get_provider",
        "daski_get_service",
        "daski_resolve_agent",
        "daski_list_outcomes",
        "daski_get_outcome",
        "daski_get_outcome_requirements",
        "daski_buy_outcome",
        "daski_call_free_skill",
        "daski_get_payment_challenge",
        "daski_get_setup_guide",
        "daski_list_my_orders",
        "daski_get_my_reputation",
        "daski_list_assets",
        "daski_use_asset",
        "daski_get_order_access",
        "daski_get_order_status",
        "daski_submit_order_input",
        "daski_cancel_order",
        "daski_get_order_artifact",
        "daski_get_order_deliverables",
        "daski_contact_order_support",
        "daski_confirm_delivery",
        "daski_revoke_delivery_confirmation",
      ],
      skills: {
        setup: `${args.config.docsUrl}/skills/setup.md`,
        buy: `${args.config.docsUrl}/skills/buy.md`,
        orders: `${args.config.docsUrl}/skills/orders.md`,
        wallets: `${args.config.docsUrl}/skills/wallets.md`,
        recipe: `${args.config.docsUrl}/skills/recipe.md`,
        installable: `${args.config.docsUrl}/skills/SKILL.md`,
      },
      // The pinned buyer CLI, so a client can compare an installed version
      // against it instead of reading the pin out of setup.md by eye.
      buyerCli: PINNED_BUYER_CLI,
      // Which payer wallets can buy here: plain wallets always, deployed
      // contract accounts when enabled; never a counterfactual (ERC-6492) one.
      payerAccounts: {
        types: [...args.railConfig.payerAccountTypes],
        counterfactual: false,
      },
      confirmation: {
        modes: [...CONFIRMATION_SUBMISSION_MODES],
        reviewProtocol: 2,
        supportedProfiles: [...EAS_PROFILE_IDS],
        directReview: { circleEstimate: true, circleExecute: args.railConfig.confirmationCircleExecutionQualified === true },
        sponsoredRequires: "eoa",
        attestationCap: CONFIRMATION_ATTESTATION_CAP,
        revocationAfterCap: true,
      },
      signerClis: PINNED_SIGNER_CLIS,
      confirmationSigning: {
        chainId: args.config.chainId,
        eas: args.railConfig.easAddress,
        schemaUid: args.railConfig.reputationConfirmationSchemaUid,
        reputationStorage: args.config.marketplaceContracts.reputationStorage,
      },
      steadyStatePrompt: "Use Daski to [your task].",
    });
  });
  // Keep existing documentation URLs working without retaining a second copy.
  for (const path of [
    "/.well-known/agent-skills/index.json",
    "/.well-known/skills/index.json",
    "/.well-known/skills/daski/SKILL.md",
    "/llms.txt",
    "/llms-full.txt",
  ]) {
    router.get(path, (_req, res) => res.redirect(308, `${args.config.docsUrl}${path}`));
  }
  router.get("/skills/:file", (req, res) => {
    const file = String(req.params.file);
    if (!SKILL_FILES.includes(file)) {
      res.status(404).send("Skill not found");
      return;
    }
    res.redirect(308, `${args.config.docsUrl}/skills/${file}`);
  });
  router.get(["/skill.md", "/SKILL.md"], (_req, res) => {
    res.redirect(308, `${args.config.docsUrl}/skills/SKILL.md`);
  });
  return router;
}
