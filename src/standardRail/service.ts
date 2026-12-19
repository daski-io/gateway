import { orderedRpcTransport } from "../rpc/orderedTransport.js";
import { embeddedReleaseCapabilities } from "./releaseCapabilities.js";
import { assertWorkerCompatibility } from "./workerCompatibility.js";
import { ReleaseSales } from "./releaseSales.js";
import { SalesOutage } from "./salesOutage.js";
import {
  probeSigners,
  SIGNER_PROBE_INTERVAL_MS,
  SignerRefused,
  SignerUnavailable,
  signerStatuses,
  signersHealthy,
  verifySigners,
  type GatewaySigners,
  type SignerStatus,
} from "./signer.js";
import { ReleaseRetirements } from "./releaseRetirements.js";
import { compactBazaarExtension, discoveryOpenApi, facilitatorDiscoveryPayment } from "./discovery.js";
import { GATEWAY_VERSION } from "../version.js";
import { StandardReviewRecovery } from "./reviewRecovery.js";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { fulfillmentClock } from "./operationsStore.js";
import { operationsSchema } from "./operationsSchema.js";
import {
  inputRequestSchema, orderDocumentsSchema, PROVIDER_LIFECYCLE_HEADERS, salesTaxAddsUp, salesTaxSchema, shipmentSchema,
} from "./orderStatusView.js";
import { supportResultSchema, validateSupportRequest } from "./supportRequest.js";
import { readinessSchema, type PurchaseReadiness } from "./readinessSchema.js";
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from "@x402/core/types";
import {
  createPublicClient,
  getAddress,
  parseAbi,
  recoverMessageAddress,
  type Hex,
} from "viem";
import type { Config } from "../config.js";
import type { Pool } from "../db/pool.js";
import { canonicalHash } from "./canonical.js";
import {
  asStandardRailError,
  isSalesOutageRefusal,
  salesPausedFromDatabase,
  signerUnavailableError,
  standardRailError,
  type StandardRailError,
  type StandardRailErrorOptions,
  type StandardRailPhase,
} from "./errors.js";
import { paymentAdmissionFailure, type ClaimedOrderReading } from "./paymentAdmission.js";
import { retryTransientRead } from "../db/transientRead.js";
import { TransactionOutcomeUnknownError } from "../db/transientTransaction.js";
import type { StandardRailConfig } from "./config.js";
import type {
  EvidenceResult,
  ReleaseEvidenceResult,
  StandardChainEvidence,
} from "./evidence.js";
import { facilitatorFailureSummary, type StandardFacilitator } from "./facilitator.js";
import { StandardRailJournal } from "./journal.js";
import {
  paymentRequired,
  paymentAuthorizationLookupKey,
  paymentIntentId,
  paymentRequirements,
  normalizePaymentPayload,
  validatePayment,
  type ValidatedAuthorization,
} from "./payment.js";
import { decryptPaymentPayload, encryptPaymentPayload } from "./secrets.js";
import { signEnvelope } from "./signing.js";
import { StandardRailStore } from "./store.js";
import type {
  CatalogSearchVocabularyV1,
  PublicOutcomeDetailV1,
  PublicOutcomeSummaryV1,
  PublicOutcomeV1,
  QuoteV1,
  StandardListing,
  StandardOrderRecord,
  StandardRailReceiptV2,
} from "./types.js";
import { verifyStandardRailManifest } from "./artifacts.js";
import { StandardRailRecoveryWorker } from "./recovery.js";
import { StandardRailIncidentStore } from "./incidents.js";
import { StandardWalletStore } from "./walletStore.js";
import { StandardWalletQueries } from "./walletQueries.js";
import type { WalletAuthorizationTransport } from "./types.js";
import { StandardAssetFederation } from "./assetFederation.js";
import { StandardAssetActions } from "./assetActions.js";
import {
  checkDeliverables,
  liftDeliverablesPart,
  type Deliverable,
  type LiftedDeliverables,
} from "./deliverables.js";
import { buildReputationRegistration } from "./reputationOrders.js";
import { isReputationEligiblePayer } from "./reputationEligibility.js";
import { StandardReputationWorker } from "./reputationWorker.js";
import { StandardConfirmations } from "./confirmations.js";
import { StandardConfirmationState } from "./confirmationState.js";
import {
  createContractVerificationEndpoint,
  createPayerSignatureVerifier,
  type PayerSignatureVerifier,
} from "./payerSignature.js";
import { chargeSignatureVerifyAdmission } from "./signatureAdmission.js";
import { base, baseSepolia } from "viem/chains";
import { activeRequestClientKey, activeRequestKey } from "../mcp/requestContext.js";
import { logger } from "../util/logger.js";
import { DirectReputationReader } from "./reputationReader.js";
import type {
  ServiceRegistrationStore,
  StoredRegistration,
} from "../serviceRegistration/store.js";
import { discardResponseBody, readBoundedJsonResponse as readBoundedJson } from "./boundedJson.js";
import { providerLifecycleRefusal } from "./lifecycleRefusal.js";
import { StandardProviderTransport } from "./providerTransport.js";
import { StandardRailCatalog } from "./catalog.js";
import { ProviderDispatchStatusUnavailable, StandardProviderDispatch } from "./providerDispatch.js";
import { StandardOperationalHealth } from "./operationalHealth.js";
import { withRpcFailover } from "../rpc/failover.js";
import { rpcReadTransport } from "../rpc/readTransport.js";
import {
  orderActionChallengeIssued, orderActionSignRequest,
  type OrderAction,
  type OrderActionChallenge,
} from "./orderAuthorization.js";
import { issueReadCapability, verifyReadCapability } from "./readCapability.js";
import { createX402OfferReceipt, x402PaymentResponse } from "./x402Receipt.js";
import { getIntakeRequirements } from "./intake.js";
import { StandardPurchaseResponses } from "./purchaseResponse.js";
import { answerRevision, StatusAnswerCache, type StatusReadVia } from "./statusAnswerCache.js";
import { ChainProviderAgentWallets, providerSignatureAccepted, type ProviderAgentWallets } from "./providerAuthority.js";
import { ProviderApprovalStore } from "../providerApprovals/store.js";
import type { SanctionsListStatus } from "./sanctionsList.js";

// How long a challenge's optional balance read waits for an RPC slot.
const PREFLIGHT_BALANCE_WAIT_MS = 5_000;

/** The environment names every offered listing needs, as release capabilities report them. */
export function commercePrerequisites(signers: Pick<GatewaySigners, "prerequisites">): string[] {
  return [...signers.prerequisites, "STANDARD_RAIL_ENCRYPTION_KEY", "CDP_API_KEY_ID",
    "CDP_API_KEY_SECRET", "STANDARD_RAIL_MANIFEST_JSON", "BASE_RPC_URL"];
}

/** A fixed-price readiness quote may last at most the sealed draft window; the
 *  challenge is still clamped to the listing's own draft window. */
export const FIXED_READINESS_QUOTE_MAX_SECONDS = 300;

/// The buyer-facing additions ride only on the payer-authorized status read
/// and the answer to an order input; the input request only while the order
/// waits for the buyer. Their values are the buyer's own: validated against
/// the mirrored schema, passed through, never stored or echoed in errors.
/// The sales tax statement must also add up to what this order paid.
function assertOrderStatusAdditions(
  response: { state?: unknown; inputRequest?: unknown; documents?: unknown; salesTax?: unknown; shipment?: unknown },
  action: string,
  orderGrossAmount: string,
): void {
  const hasRequest = "inputRequest" in response;
  const hasDocuments = "documents" in response;
  const hasSalesTax = "salesTax" in response;
  const hasShipment = "shipment" in response;
  if (!hasRequest && !hasDocuments && !hasSalesTax && !hasShipment) return;
  if ((action !== "status" && action !== "input") || (hasRequest && response.state !== "input-required")) {
    throw standardRailError("INTERNAL_ERROR", {
      phase: "dispatch",
      internalMessage: "PROVIDER_LIFECYCLE_UNEXPECTED_CONTENT",
    });
  }
  const salesTax = hasSalesTax ? salesTaxSchema.safeParse(response.salesTax) : null;
  if ((hasRequest && !inputRequestSchema.safeParse(response.inputRequest).success) ||
      (hasDocuments && !orderDocumentsSchema.safeParse(response.documents).success) ||
      (salesTax && (!salesTax.success || !salesTaxAddsUp(salesTax.data, orderGrossAmount))) ||
      (hasShipment && !shipmentSchema.safeParse(response.shipment).success)) {
    throw standardRailError("INTERNAL_ERROR", {
      phase: "dispatch",
      internalMessage: "PROVIDER_ORDER_STATUS_VIEW_INVALID",
    });
  }
}

function assertExactKeys(value: unknown, expected: readonly string[], label: string): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw standardRailError("INTERNAL_ERROR", {
      phase: "dispatch",
      internalMessage: `${label} must be an object`,
    });
  }
  const actual = Object.keys(value).sort();
  const required = [...expected].sort();
  if (actual.length !== required.length || actual.some((key, index) => key !== required[index])) {
    throw standardRailError("INTERNAL_ERROR", {
      phase: "dispatch",
      internalMessage: `${label} fields are invalid`,
    });
  }
}

/**
 * A paid order on its way to its result: settled, released and dispatching,
 * waiting for dispatch recovery to learn the provider's task, or with the
 * provider. Nothing has failed.
 */
const DELIVERING_STATES: ReadonlySet<StandardOrderRecord["state"]> = new Set([
  "FACILITATOR_CONFIRMED", "DEPOSIT_FINAL", "RELEASE_FINAL", "DISPATCH_STARTED", "DISPATCH_AMBIGUOUS", "DISPATCHED",
]);

/** States an order enters only once its provider has a task for it. */
const PROVIDER_TASK_STATES: ReadonlySet<StandardOrderRecord["state"]> = new Set([
  "DISPATCHED", "INPUT_REQUIRED", "FULFILLED",
]);

/**
 * ARTIFACT_NOT_AVAILABLE for an order in this state, with `deliveryState`
 * saying where its delivery stands. A paid order still being delivered is not
 * a failure: answering it like one told agents to stop and report an order
 * that was on its way (agent bench, November 2026). The message keeps its
 * wording, which buyer CLIs before `deliveryState` read.
 */
export function artifactNotAvailable(
  state: StandardOrderRecord["state"],
  fixed: Pick<StandardRailErrorOptions, "correlationId"> = {},
): StandardRailError {
  if (DELIVERING_STATES.has(state)) {
    return standardRailError("ARTIFACT_NOT_AVAILABLE", {
      ...fixed,
      deliveryState: "delivering",
      message: "The order is paid and still being delivered; it has no artifact yet",
      nextAction: "Read the order status again shortly. Artifacts are available once it is completed or " +
        "completed after recovery.",
    });
  }
  if (state === "INPUT_REQUIRED") {
    // Reading the artifact again changes nothing until the payer answers.
    return standardRailError("ARTIFACT_NOT_AVAILABLE", {
      ...fixed,
      deliveryState: "awaiting_input",
      retryable: false,
      message: "The order is waiting for the payer's input; it has no artifact yet",
      nextAction: "Read the order status for its inputRequest and answer it with daski_submit_order_input. " +
        "Artifacts are available once it is completed or completed after recovery.",
    });
  }
  return standardRailError("ARTIFACT_NOT_AVAILABLE", { ...fixed, deliveryState: "not_delivering" });
}

/**
 * An artifact read on an order the provider has no task for. There is no
 * artifact to read, which is the documented ARTIFACT_NOT_AVAILABLE, never a
 * server fault. A dispatched order without its task is the gateway's own
 * inconsistency and stays an internal error.
 */
export function artifactWithoutProviderTask(state: StandardOrderRecord["state"]): StandardRailError {
  if (PROVIDER_TASK_STATES.has(state)) {
    return standardRailError("INTERNAL_ERROR", { phase: "dispatch", internalMessage: "PROVIDER_TASK_NOT_AVAILABLE" });
  }
  return artifactNotAvailable(state);
}

function isTransitionConflict(error: unknown): boolean {
  return error instanceof Error && error.message === "ORDER_TRANSITION_CONFLICT";
}

/** The facilitator's refusal reason, bounded to a safe charset for the client. */
function facilitatorReason(verify: { invalidReason?: string | undefined; invalidMessage?: string | undefined }): string | undefined {
  const reason = verify.invalidReason ?? verify.invalidMessage;
  if (typeof reason !== "string" || reason.length === 0) return undefined;
  return reason.replace(/[^\x20-\x7e]/g, "?").slice(0, 128);
}

/**
 * Facilitator signature refusals map to the gateway's own signature codes
 * (spec B4): an undeployed smart wallet is the counterfactual refusal, any
 * other signature refusal is SIGNATURE_INVALID, and the rest stay
 * FACILITATOR_REJECTED.
 */
export function facilitatorRefusalCode(verify: {
  invalidReason?: string | undefined;
  invalidMessage?: string | undefined;
}): "SIGNATURE_COUNTERFACTUAL_REJECTED" | "SIGNATURE_INVALID" | "FACILITATOR_REJECTED" {
  const text = `${verify.invalidReason ?? ""} ${verify.invalidMessage ?? ""}`;
  if (/undeployed|ErrUndeployedSmartWallet|counterfactual/i.test(text)) {
    return "SIGNATURE_COUNTERFACTUAL_REJECTED";
  }
  if (/signature/i.test(text)) return "SIGNATURE_INVALID";
  return "FACILITATOR_REJECTED";
}

const OPERATIONAL_HEALTH_MEMO_MS = 15_000;

// A finished local commerce check is reused this long while what it reads is
// unchanged on this replica: registrations, hosted approvals and servicing
// admissions. A change made by another replica shows within this window.
const LOCAL_COMMERCE_MEMO_MS = 5_000;

// Startup waits this long for the first public reputation projection so the
// first visitor does not pay for it; a slower chain finishes in the background.
const PROJECTION_WARMUP_TIMEOUT_MS = 15_000;

/**
 * Room after the moment an unpaid authorization can be proven, for the
 * recovery pass that closes the order (with the recovery interval added). It
 * is an expectation, not a promise: a busy recovery queue, chain reads that
 * fail, or a capture whose evidence takes longer can leave the order pending
 * past it.
 */
const OUTCOME_KNOWN_MARGIN_MS = 60_000;

/** The longest wait a pending settlement names in Retry-After. */
const MAX_OUTCOME_RETRY_AFTER_SECONDS = 3_600;

/** The authorization's `validBefore`, in seconds. */
function authorizationValidBefore(payment: PaymentPayload): number {
  const value = (payment.payload.authorization as { validBefore?: unknown } | undefined)?.validBefore;
  if ((typeof value !== "string" && typeof value !== "number") || !/^\d+$/.test(String(value))) {
    throw new Error("Recovery authorization validity is malformed");
  }
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new Error("Recovery authorization validity is invalid");
  return seconds;
}

/**
 * Whether a provider lifecycle state would still move an order in this state:
 * the transitions `applyLifecycleResult` makes, which a remembered status
 * answer must not skip. Keep the two in step.
 */
export function providerStateAhead(providerState: unknown, orderState: string): boolean {
  if (providerState === "input-required") return orderState === "DISPATCHED";
  if (providerState === "working") return orderState === "INPUT_REQUIRED";
  if (providerState === "completed" || providerState === "failed" || providerState === "canceled") {
    return orderState === "DISPATCHED" || orderState === "INPUT_REQUIRED";
  }
  return false;
}

export class StandardRailService {
  private readonly store: StandardRailStore;
  private readonly journal: StandardRailJournal;
  private readonly providerTransport: StandardProviderTransport;
  private readonly catalog: StandardRailCatalog;
  private readonly dispatcher: StandardProviderDispatch;
  /** The provider agents' current agent wallets, for orders of versions committed before an authority switch. */
  private readonly providerWallets: ProviderAgentWallets;
  private readonly operationalHealthReporter: StandardOperationalHealth;
  private readonly recovery: StandardRailRecoveryWorker;
  private readonly incidents: StandardRailIncidentStore;
  private readonly walletStore: StandardWalletStore;
  private readonly walletQueries: StandardWalletQueries;
  private readonly assetFederation: StandardAssetFederation;
  private readonly assetActions: StandardAssetActions;
  private readonly reputationWorker: StandardReputationWorker;
  readonly reviewRecovery: StandardReviewRecovery;
  private readonly confirmations: StandardConfirmations;
  private readonly confirmationState: StandardConfirmationState;
  private readonly payerSignature: PayerSignatureVerifier;
  private readonly reputationReader: DirectReputationReader;
  private readonly purchaseResponses = new StandardPurchaseResponses();
  private statusAnswerCache?: StatusAnswerCache;
  private dependenciesReady = false;
  private locallyReady = false;
  private backgroundStarted = false;
  private operationalHealthMemo: {
    expiresAt: number;
    value: Promise<Awaited<ReturnType<StandardOperationalHealth["read"]>>>;
  } | null = null;
  private readinessInterval: NodeJS.Timeout | null = null;
  private dependencyInterval: NodeJS.Timeout | null = null;
  private signerProbeInterval: NodeJS.Timeout | null = null;
  private readinessRetry: NodeJS.Timeout | null = null;
  private readinessRefresh: Promise<void> | null = null;
  readonly railProfileHash: Hex;
  readonly releaseSales: ReleaseSales;
  readonly releaseRetirements: ReleaseRetirements;
  readonly salesOutage: SalesOutage;
  /** Hosted provider approvals (docs/provider-approvals.md), shared with the approval routes and sweep. */
  readonly providerApprovals: ProviderApprovalStore;

  constructor(
    private readonly appConfig: Config,
    private readonly railConfig: StandardRailConfig,
    private readonly pool: Pool,
    private readonly facilitator: StandardFacilitator,
    private readonly evidence: StandardChainEvidence,
    registrations: ServiceRegistrationStore,
    refreshRegistration: (record: StoredRegistration) => Promise<void>,
    fetchFn: typeof fetch = fetch,
    federationPermitPool: Pool = pool,
    lockPool: Pool = pool,
  ) {
    this.store = new StandardRailStore(pool, lockPool);
    this.releaseSales = new ReleaseSales(pool);
    this.salesOutage = new SalesOutage(pool, railConfig.environment);
    this.providerApprovals = new ProviderApprovalStore(pool, appConfig.chainId);
    this.releaseRetirements = new ReleaseRetirements(pool, {
      environment: railConfig.environment, chainId: appConfig.chainId, account: railConfig.signers.artifact("gateway-dispatch").account,
      providerAudience: async providerAgentId => {
        const audiences = [...new Set(railConfig.manifest.providerControlProfiles
          .filter(profile => profile.payload.providerAgentId === providerAgentId).map(profile => profile.payload.providerAudience))];
        if (audiences.length > 1) throw new Error("RETIREMENT_PROVIDER_AUDIENCE_REQUIRED");
        if (audiences.length === 1) return audiences[0]!;
        // A provider the manifest carries no profile for is addressed as its
        // approval record addresses it, current or last revoked.
        const approved = await this.providerApprovals.latest(providerAgentId);
        if (!approved) throw new Error("RETIREMENT_PROVIDER_AUDIENCE_REQUIRED");
        return approved.record.payload.providerAudience;
      },
    });
    this.incidents = new StandardRailIncidentStore(pool);
    this.journal = new StandardRailJournal(pool);
    this.providerTransport = new StandardProviderTransport(fetchFn);
    const chain = appConfig.chainId === 8453 ? base : baseSepolia;
    // One payer-signature verifier for every site. The contract path holds at
    // most CONTRACT_VERIFICATION_PER_CALLER verifications per requesting
    // client (never per claimed payer, which is what the verification has yet
    // to establish), charges the global admission before its bounded RPC call,
    // and talks to the node through raw eth_call only.
    this.payerSignature = createPayerSignatureVerifier({
      accountTypes: railConfig.payerAccountTypes,
      timeoutMs: railConfig.payerSignatureVerifyTimeoutMs,
      endpoints: railConfig.evidenceRpcUrls.map((url) => createContractVerificationEndpoint({
        maxPerMinute: railConfig.rpcReadMaxPerMinute,
        url, chain, timeoutMs: railConfig.payerSignatureVerifyTimeoutMs, fetchFn,
      })),
      admit: ({ context }) => chargeSignatureVerifyAdmission(
        pool,
        railConfig.abuse.signatureVerificationsGlobalPerMinute,
        context,
      ),
      caller: activeRequestClientKey,
    });
    this.walletStore = new StandardWalletStore(pool, railConfig, appConfig.chainId, this.payerSignature);
    this.walletQueries = new StandardWalletQueries(
      pool,
      this.walletStore,
      railConfig,
      appConfig.chainId === 8453 ? base : baseSepolia,
    );
    this.assetFederation = new StandardAssetFederation(
      pool,
      railConfig,
      appConfig.chainId,
      this.walletStore,
      (listing, endpoint, init) => this.providerFetch(listing, endpoint, init),
      undefined,
      federationPermitPool,
    );
    this.assetActions = new StandardAssetActions(
      pool,
      railConfig,
      appConfig.chainId,
      this.walletStore,
      this.assetFederation,
      (active, endpoint, init) => this.providerFetch(active.listing, endpoint, init),
    );
    this.confirmationState = new StandardConfirmationState(
      pool,
      railConfig,
      chain,
      async (orderId, client) => { await this.store.bumpCapabilityEpoch(orderId, client); },
    );
    this.reputationWorker = new StandardReputationWorker(
      pool,
      railConfig,
      chain,
      undefined,
      (blockNumber) => this.reputationReader.invalidate(blockNumber),
      this.confirmationState,
    );
    this.reviewRecovery = new StandardReviewRecovery(pool,railConfig,chain.id,this.confirmationState,undefined,
      id => this.reputationWorker.reconcileForRetry(id));
    this.operationalHealthReporter = new StandardOperationalHealth(pool, this.reputationWorker);
    this.confirmations = new StandardConfirmations(
      pool,
      railConfig,
      chain,
      this.confirmationState,
    );
    this.reputationReader = new DirectReputationReader(
      railConfig,
      appConfig.chainId === 8453 ? base : baseSepolia,
      pool,
      appConfig.marketplaceContracts,
    );
    this.catalog = new StandardRailCatalog(
      railConfig,
      appConfig,
      registrations,
      refreshRegistration,
      this.reputationReader,
      { reader: this.providerApprovals, hostedOrigins: appConfig.hostedProviderOrigins ?? [] },
    );
    this.railProfileHash = canonicalHash(railConfig.manifest.activeRailProfile);
    this.providerWallets = new ChainProviderAgentWallets({
      rpcUrls: railConfig.evidenceRpcUrls,
      chain,
      identityRegistry: appConfig.marketplaceContracts.identityRegistry,
      finalityTag: railConfig.finalityTag,
      maxPerMinute: railConfig.rpcReadMaxPerMinute,
    });
    this.dispatcher = new StandardProviderDispatch(
      appConfig,
      railConfig,
      this.journal,
      this.store,
      (listing, endpoint, init) => this.providerFetch(listing, endpoint, init),
      this.railProfileHash,
      { agentWallet: (providerAgentId) => this.providerWallets.agentWallet(providerAgentId) },
    );
    this.recovery = new StandardRailRecoveryWorker({
      config: railConfig,
      store: this.store,
      listing: (providerAgentId, outcomeId) => this.listing(providerAgentId, outcomeId),
      resumePaid: async (order) => { await this.resumePaidOrder(order); },
      cleanup: async () => {
        await this.journal.cleanupExpiredActionAuthorizations();
        await this.walletStore.cleanupExpiredAuthorizations();
        await this.store.pruneUnpaidDrafts();
      },
    });
  }

  async initialize(): Promise<void> {
    assertWorkerCompatibility(embeddedReleaseCapabilities().artifact);
    await verifyStandardRailManifest(this.railConfig.manifest, {
      environment: this.railConfig.environment,
      chainId: this.appConfig.chainId,
      gatewayAudience: this.railConfig.gatewayAudience,
      signers: this.railConfig.trustedSigners,
      splitterFactoryRuntimeCodeHash: this.railConfig.splitterFactoryRuntimeCodeHash,
      splitterCreationCodeHash: this.railConfig.splitterCreationCodeHash,
    });
    if (
      getAddress(this.railConfig.manifest.chainEvidencePolicy.payload.canonicalToken) !==
      getAddress(this.appConfig.usdc.address)
    ) throw new Error("Standard-rail canonical token does not match the reviewed USDC domain");
    const rail = this.railConfig.manifest.activeRailProfile.payload;
    if (
      rail.chainId !== this.appConfig.chainId || rail.environment !== this.railConfig.environment ||
      getAddress(this.railConfig.manifest.facilitatorProfile.payload.asset) !==
        getAddress(this.appConfig.usdc.address) ||
      this.railConfig.manifest.facilitatorProfile.payload.baseUrl !==
        this.railConfig.facilitatorBaseUrl
    ) throw new Error("Standard-rail manifest does not match this runtime");
    await this.assetFederation.activateAdmissions({ readOnly: true });
    await this.validateLocalCommerce();
    // Privy signing: each wallet must hold its configured address and this
    // role's signer before the gateway serves.
    await verifySigners(this.railConfig.signers);
    await this.store.admitManifest(this.railConfig.manifest);
    this.locallyReady = true;
  }

  /** Called by the listening lifecycle after local compatibility passed. */
  startBackground(): void {
    if (!this.locallyReady || this.backgroundStarted) return;
    this.backgroundStarted = true;
    void this.assetFederation.activateAdmissions().catch(error =>
      logger.error("servicing activation remains pending", { error }));
    void this.refreshDependencyReadiness().catch(() => undefined);
    void this.warmPublicProjection().catch(() => undefined);
    this.reputationReader.start();
    this.recovery.start();
    this.reputationWorker.start();
    this.readinessInterval = setInterval(() => {
      void this.assetFederation.activateAdmissions().catch(() => undefined);
      void verifySigners(this.railConfig.signers).catch((error) =>
        logger.warn("gateway signer attachment check failed", { error }));
    }, this.railConfig.readinessIntervalMs);
    this.readinessInterval.unref();
    // The dependency checks only set /health/ready: deposits, releases and
    // screening prove the token and oracle again when they use them. They
    // read the chain seven times, so they run hourly by default; a failure
    // still retries within 30 seconds (scheduleReadinessRetry).
    this.dependencyInterval = setInterval(() => {
      void this.refreshDependencyReadiness().catch(() => undefined);
    }, this.railConfig.dependencyCheckIntervalMs);
    this.dependencyInterval.unref();
    // An unhealthy signer gets a harmless probe: live sales are refused
    // before anything is signed, so they cannot restore its health.
    this.signerProbeInterval = setInterval(() => {
      void probeSigners(this.railConfig.signers, this.appConfig.chainId);
    }, SIGNER_PROBE_INTERVAL_MS);
    this.signerProbeInterval.unref();
  }

  private localCommerceMemo?: {
    /** What the check read, taken when it started; null before it starts. */
    version: string | null;
    started: boolean;
    expiresAt: number;
    result: ReturnType<StandardRailService["checkLocalCommerce"]>;
  };

  /**
   * The local commerce check, shared by startup, /health/live and the release
   * capabilities read. A check rebuilds every paid listing and costs about a
   * CPU-second on the sandbox catalog; run once per caller, the release
   * engine's concurrent reads held the whole event loop for seconds (sandbox
   * release, November 29, 2026). So:
   *
   * - callers share a running check while its memo version holds, and a
   *   finished one for LOCAL_COMMERCE_MEMO_MS after it;
   * - one check runs at a time: a caller that needs a newer one waits for the
   *   running check to end, and callers arriving meanwhile share that next
   *   check, which reads what is current when it starts;
   * - a failed check is never reused; one Postgres could not complete is
   *   read again first.
   */
  private validateLocalCommerce(): ReturnType<StandardRailService["checkLocalCommerce"]> {
    const memo = this.localCommerceMemo;
    if (memo && !memo.started) return memo.result;
    if (memo && memo.version === this.localCommerceVersion() && memo.expiresAt > Date.now()) return memo.result;
    const running = memo?.expiresAt === Number.POSITIVE_INFINITY ? memo.result : undefined;
    const next: NonNullable<StandardRailService["localCommerceMemo"]> = {
      version: null, started: false, expiresAt: Number.POSITIVE_INFINITY, result: undefined as never,
    };
    const start = () => {
      next.started = true;
      next.version = this.localCommerceVersion();
      // The catalog fails a check on a read Postgres could not complete this
      // time (a deadlock while another image starts); read it again here, so
      // startup and readiness do not fail on it.
      return retryTransientRead(() => this.checkLocalCommerce());
    };
    next.result = running ? running.then(start, start) : start();
    this.localCommerceMemo = next;
    next.result.then(
      // Without a version (test doubles) a check is shared only while it runs.
      () => { next.expiresAt = next.version === null ? 0 : Date.now() + LOCAL_COMMERCE_MEMO_MS; },
      () => { if (this.localCommerceMemo === next) this.localCommerceMemo = undefined; },
    );
    return next.result;
  }

  /**
   * What the local commerce check reads, as this replica sees it change: the
   * catalog's memo version (registration writes and hosted approvals) and the
   * servicing admissions, which choose a provider's control profile.
   */
  private localCommerceVersion(): string | null {
    const catalog = typeof this.catalog.memoVersion === "function" ? this.catalog.memoVersion() : null;
    if (catalog === null) return null;
    return `${catalog}:${this.assetFederation.admissionVersion ?? 0}`;
  }

  private async checkLocalCommerce() {
    const listings = await this.catalog.validateCommerce(this.railConfig.commerceBaseline?.offered.map(item => item.listingManifestHash) ?? []);
    const baseline = this.railConfig.commerceBaseline;
    if (baseline) {
      if (baseline.network !== this.appConfig.x402Network) throw new Error("COMMERCE_BASELINE_NETWORK_MISMATCH");
      for (const expected of baseline.offered) {
        if (!listings.some(item => item.listingManifestHash === expected.listingManifestHash &&
          item.skillContractHash === expected.skillContractHash && item.serviceId === expected.serviceId)) {
          throw new Error("COMMERCE_BASELINE_CONTRACT_MISSING");
        }
        if (expected.localPrerequisites.some(name => !this.railConfig.localPrerequisites?.has(name))) {
          throw new Error("COMMERCE_BASELINE_PREREQUISITE_MISSING");
        }
      }
    }
    return listings;
  }

  private commerceReadinessMemo?: { expiresAt: number; result: Promise<boolean> };

  async commerceReadiness(): Promise<boolean> {
    if (!this.locallyReady) return false;
    const cached = this.commerceReadinessMemo;
    if (cached && cached.expiresAt > Date.now()) return cached.result;
    // One in-flight local check per replica, bounded cache for public probes.
    // Availability upstreams remain outside rollout readiness.
    const result = (async () => {
      try {
        await this.pool.query("SELECT 1");
        await this.assetFederation.activateAdmissions({ readOnly: true });
        await this.validateLocalCommerce();
        return true;
      } catch { return false; }
    })();
    const memo = { expiresAt: Number.POSITIVE_INFINITY, result };
    this.commerceReadinessMemo = memo;
    void result.finally(() => { memo.expiresAt = Date.now() + 2_000; });
    return result;
  }

  async setAssetActionTarget(request: { requestId: string; providerAgentId: string; expectedEpoch: number; targetEpoch: number }) {
    if (!await this.commerceReadiness()) throw new Error("LOCAL_COMMERCE_UNREADY");
    await this.assetFederation.setTarget(request);
    await this.assetFederation.activateAdmissions();
    return this.assetFederation.targetStatus(request.providerAgentId);
  }

  assetActionTargetStatus(providerAgentId: string) { return this.assetFederation.targetStatus(providerAgentId); }

  async releaseCapabilities() {
    return retryTransientRead(() => this.readReleaseCapabilities());
  }

  private async readReleaseCapabilities() {
    const executableListings = (await this.validateLocalCommerce()).map(item => ({ ...item,
      localPrerequisites: commercePrerequisites(this.railConfig.signers),
    }));
    const { artifact, artifactManifestHash } = embeddedReleaseCapabilities();
    const current = await this.pool.query<{ admission_hash: Buffer }>(
      "SELECT admission_hash FROM standard_provider_servicing_admissions WHERE current");
    const hashes = this.manifestHashes();
    const carriedAdmissions = this.railConfig.manifest.servicingAdmissions.map((admission, index) => {
      const catalog = hashes.actionCatalogs.get(admission.payload.actionCatalogHash);
      return {
        providerAgentId: admission.payload.providerAgentId, admissionHash: hashes.servicingAdmissions[index],
        epoch: admission.payload.actionCatalogEpoch,
        actionIds: catalog?.payload.actions.map(action => action.actionId) ?? [],
        actionCatalogHash: admission.payload.actionCatalogHash,
        catalogKnown: catalog !== undefined,
        actions: catalog?.payload.actions.map(action =>
          ({serviceId:action.serviceId,actionDefinitionHash:action.actionDefinitionHash})) ?? null,
      };
    });
    // The profiles of the manifest this process verified when it started.
    // The artifact route also answers every profile an earlier start stored,
    // so only this list says what the answering deployment carries.
    const controlProfiles = this.railConfig.manifest.providerControlProfiles.map((profile, index) => ({
      providerAgentId: profile.payload.providerAgentId, profileHash: hashes.providerControlProfiles[index],
      servicingProfileEpoch: profile.payload.servicingProfileEpoch,
      assetResponseKey: profile.payload.assetResponseKey, providerAudience: profile.payload.providerAudience,
    }));
    return {
      ...artifact,
      // The image can approve hosted providers (its release-capabilities.json);
      // this deployment does only while HOSTED_PROVIDER_ORIGINS names an origin.
      providerApprovals: artifact.providerApprovals === "database" &&
        (this.appConfig.hostedProviderOrigins?.length ?? 0) > 0 ? "database" : "off",
      artifactManifestHash, deploymentId: process.env.RAILWAY_DEPLOYMENT_ID ?? null,
      network: this.appConfig.x402Network,
      executableListings, runtimeMappings: executableListings, carriedAdmissions, controlProfiles,
      retirements: await this.releaseRetirements.inventory(),
      retainedAdmissions: await this.releaseRetirements.retainedAdmissions(),
      currentAdmissions: carriedAdmissions.filter(item => current.rows.some(row =>
        "0x" + row.admission_hash.toString("hex") === item.admissionHash)),
      workerFormats: ["standard-orders-v1", "dispatch-journal-v2", "review-journal-v1"],
    };
  }

  private manifestHashesMemo?: {
    servicingAdmissions: Hex[];
    providerControlProfiles: Hex[];
    actionCatalogs: Map<string, StandardRailConfig["manifest"]["actionCatalogs"][number]>;
  };

  /** The startup manifest's hashes: it never changes while the process runs. */
  private manifestHashes() {
    if (this.manifestHashesMemo) return this.manifestHashesMemo;
    const { manifest } = this.railConfig;
    const actionCatalogs = new Map<string, StandardRailConfig["manifest"]["actionCatalogs"][number]>();
    for (const catalog of manifest.actionCatalogs) {
      const hash = canonicalHash(catalog);
      if (!actionCatalogs.has(hash)) actionCatalogs.set(hash, catalog);
    }
    return this.manifestHashesMemo = {
      servicingAdmissions: manifest.servicingAdmissions.map(admission => canonicalHash(admission)),
      providerControlProfiles: manifest.providerControlProfiles.map(profile => canonicalHash(profile)),
      actionCatalogs,
    };
  }

  reconcileReputationForRetry(operationId: string): Promise<void> {
    return this.reputationWorker.reconcileForRetry(operationId);
  }

  providerStatusForRevival(
    order: Pick<StandardOrderRecord, "orderId" | "providerTaskId">,
    listing: StandardListing,
    dispatchHash: Hex,
  ): Promise<string> {
    return this.dispatcher.statusForRevival(order, listing, dispatchHash);
  }

  providerHeldDispatch(orderId: string, listing: StandardListing, dispatchHash: Hex):
    Promise<{ taskId: string; state: string } | null> {
    return this.dispatcher.heldDispatch(orderId, listing, dispatchHash);
  }

  async stop(): Promise<void> {
    this.statusAnswerCache?.close();
    if (this.readinessInterval) clearInterval(this.readinessInterval);
    this.readinessInterval = null;
    if (this.dependencyInterval) clearInterval(this.dependencyInterval);
    this.dependencyInterval = null;
    if (this.signerProbeInterval) clearInterval(this.signerProbeInterval);
    this.signerProbeInterval = null;
    if (this.readinessRetry) clearTimeout(this.readinessRetry);
    this.readinessRetry = null;
    await this.readinessRefresh?.catch(() => undefined);
    this.reputationReader.stop();
    await Promise.all([
      this.recovery.stop(),
      this.reputationWorker.stop(),
      this.purchaseResponses.drain(),
    ]);
  }

  // The last dependency check's verdict, held until the next check: it has
  // no age limit, so the hourly cadence never turns /health/ready unready by
  // itself. Only a failed check does, and that retries within 30 seconds.
  areDependenciesReady(): boolean {
    return this.dependenciesReady;
  }

  /** Both signing roles healthy: attached, and no refusal or run of unavailable answers. */
  signerHealth(): boolean {
    return signersHealthy(this.railConfig.signers);
  }

  signerStatuses(): SignerStatus[] {
    return signerStatuses(this.railConfig.signers);
  }

  /** New challenges, claims and submissions wait for healthy signers. */
  private assertSignersHealthy(phase: StandardRailPhase, captured = false): void {
    if (!this.signerHealth()) throw signerUnavailableError({ phase, gate: true, captured });
  }

  // /health/ready is unauthenticated and rate limited only at the public
  // read budget; each fresh read costs four aggregate scans and three RPC
  // calls, so one observation is shared for a short window.
  operationalHealth(): Promise<Awaited<ReturnType<StandardOperationalHealth["read"]>>> {
    const now = Date.now();
    const memo = this.operationalHealthMemo;
    if (memo && memo.expiresAt > now) return memo.value;
    const value = this.operationalHealthReporter.read();
    this.operationalHealthMemo = { expiresAt: now + OPERATIONAL_HEALTH_MEMO_MS, value };
    value.catch(() => {
      if (this.operationalHealthMemo?.value === value) this.operationalHealthMemo = null;
    });
    return value;
  }

  /** The OFAC list screening uses, for /health/ready. */
  screeningListStatus(): SanctionsListStatus {
    return this.evidence.screeningListStatus();
  }

  publicArtifact(hash: string): Promise<unknown | null> {
    return this.catalog.publicArtifact(hash);
  }

  private refreshDependencyReadiness(): Promise<void> {
    if (this.readinessRefresh) return this.readinessRefresh;
    this.readinessRefresh = (async () => {
      try {
        await this.assertRailFence();
        await this.facilitator.assertSupported(this.appConfig.x402Network);
        await this.evidence.verifyCanonicalToken(this.appConfig.chainId);
        await this.evidence.verifyScreeningOracle(
          this.railConfig.screeningPolicy.sanctionsOracle,
          this.railConfig.screeningPolicy.sanctionsOracleRuntimeCodeHash,
        );
        await this.evidence.verifyScreeningList();
        this.dependenciesReady = true;
        if (this.readinessRetry) clearTimeout(this.readinessRetry);
        this.readinessRetry = null;
      } catch (error) {
        this.dependenciesReady = false;
        this.scheduleReadinessRetry();
        throw error;
      } finally {
        this.readinessRefresh = null;
      }
    })();
    return this.readinessRefresh;
  }

  // The steady dependency cadence is slow to spare RPC quota; a failed probe must clear faster.
  private scheduleReadinessRetry(): void {
    if (!this.dependencyInterval || this.readinessRetry) return;
    this.readinessRetry = setTimeout(() => {
      this.readinessRetry = null;
      void this.refreshDependencyReadiness().catch(() => undefined);
    }, Math.min(30_000, this.railConfig.dependencyCheckIntervalMs));
    this.readinessRetry.unref();
  }

  /** An unknown, consumed, expired, or tampered action challenge: one incident, one public code. */
  private async refuseActionChallenge(
    order: { orderId: string; state: StandardOrderRecord["state"] },
    action: string,
    nonce: string,
    error: unknown,
  ): Promise<ReturnType<typeof standardRailError>> {
    if (error instanceof Error && error.message === "ACTION_CHALLENGE_INVALID_OR_REPLAYED") {
      await this.incidents.record({
        kind: "action_authorization_reuse_or_tamper",
        orderId: order.orderId,
        state: order.state,
        details: { action, nonce },
      });
    }
    return standardRailError("WALLET_AUTHORIZATION_INVALID", { cause: error });
  }

  private async providerFetch(
    listing: Pick<StandardListing, "providerControlProfile">,
    endpoint: string,
    init: RequestInit,
    requestScoped = false,
  ): Promise<Response> {
    return this.withRailFence(() => this.providerTransport.fetch(
      listing,
      endpoint,
      init,
      { requestScoped },
    ));
  }

  private async settlementCaptured(order: StandardOrderRecord): Promise<boolean> {
    if (!order.payer) {
      throw new Error("Settlement recovery is missing the encrypted authorization");
    }
    const payment = this.storedPayment(order);
    const authorization = payment.payload.authorization as Record<string, unknown> | undefined;
    const nonce = authorization?.nonce;
    if (typeof nonce !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(nonce)) {
      throw new Error("Settlement recovery authorization nonce is malformed");
    }
    const listing = order.listing;
    return this.evidence.authorizationUsed(
      getAddress(listing.commitment.payload.canonicalToken),
      getAddress(order.payer),
      nonce as Hex,
    );
  }

  private paymentNonce(order: StandardOrderRecord): Hex {
    const payment = this.storedPayment(order);
    const nonce = (payment.payload.authorization as { nonce?: unknown } | undefined)?.nonce;
    if (typeof nonce !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(nonce)) {
      throw new Error("Recovery authorization nonce is malformed");
    }
    return nonce as Hex;
  }

  private paymentAuthorizationValidBefore(order: StandardOrderRecord): number {
    return authorizationValidBefore(this.storedPayment(order));
  }

  /**
   * When an authorization that settled nothing can be proven unpaid: its
   * expiry plus the confirmations and source lag the chain evidence waits for.
   */
  private finalNoCaptureAtMs(validBefore: number): number {
    const policy = this.railConfig.manifest.chainEvidencePolicy.payload;
    return (
      validBefore +
      (this.railConfig.finalityConfirmations + policy.maximumSourceLagBlocks) * policy.finalityBlockTimeSeconds
    ) * 1_000;
  }

  /**
   * When the outcome of a settlement the gateway cannot confirm is expected to
   * be known: by then recovery has usually either proven the payment and
   * carried the order on, or proven it unpaid and closed it NOT_SETTLED. Null
   * when the payment names no usable expiry.
   */
  private settlementOutcomeExpectedAt(payment: PaymentPayload): Date | null {
    try {
      const at = new Date(
        this.finalNoCaptureAtMs(authorizationValidBefore(payment)) +
          OUTCOME_KNOWN_MARGIN_MS + this.railConfig.recoveryIntervalMs,
      );
      at.toISOString();
      return at;
    } catch {
      return null;
    }
  }

  private storedPayment(order: StandardOrderRecord): PaymentPayload {
    if (!order.encryptedPaymentPayload || !order.paymentPayloadHash) {
      throw new Error("Recovery is missing the encrypted authorization");
    }
    const payment = decryptPaymentPayload<PaymentPayload>(
      this.railConfig.encryptionKey,
      order.encryptedPaymentPayload,
    );
    if (canonicalHash(payment) !== order.paymentPayloadHash) {
      throw new Error("Recovery payment payload does not match its durable hash");
    }
    return payment;
  }

  private async resumePreSettlement(
    initial: StandardOrderRecord,
    listing: StandardListing,
  ): Promise<StandardOrderRecord> {
    let order = initial;
    if (!order.payer || !["ATTEMPT_OPENED", "VERIFIED", "SETTLE_INVOKED"].includes(order.state)) {
      return order;
    }
    const payment = this.storedPayment(order);
    if (await this.releaseSales.isParked(order.orderId)) return order;
    if (order.state === "SETTLE_INVOKED") {
      const persisted = await this.journal.settlementRecord(order.orderId);
      if (persisted) {
        return this.store.transition(
          order,
          "FACILITATOR_CONFIRMED",
          "persisted_authenticated_settlement_response_recovered",
          { settlementTxHash: persisted.transactionHash },
        );
      }
      return this.store.transition(
        order,
        "SETTLEMENT_AMBIGUOUS",
        "settle_invocation_outcome_unknown",
      );
    }
    if (this.paymentAuthorizationValidBefore(order) <= Math.floor(Date.now() / 1_000) + 10) {
      return order;
    }
    // A sales outage or an unhealthy signer submits nothing new. The
    // authorization stays as it is and settles once both recover, while it
    // is still valid.
    if (!this.signerHealth() || !(await this.salesOutage.status()).salesOpen) return order;
    const requirements = paymentRequirements(
      this.appConfig,
      listing,
      order.grossAmount,
      this.orderPaymentTimeout(order),
    );
    if (order.state === "ATTEMPT_OPENED") {
      await this.screenParticipants(listing, getAddress(order.payer));
      const recorded = await this.journal.verifyRecord(order.orderId);
      let verified = recorded?.valid;
      if (verified === undefined) {
        await this.journal.markVerifyInvoked(order.orderId);
        const verify = await this.withRailFence(() => this.facilitator.verify(facilitatorDiscoveryPayment(this.appConfig, listing, payment), requirements));
        verified = Boolean(
          verify.isValid && verify.payer && getAddress(verify.payer) === getAddress(order.payer),
        );
        await this.journal.recordVerify(order.orderId, canonicalHash(verify), verified);
      }
      if (!verified) {
        return this.store.transition(order, "VERIFY_REJECTED", "recovered_facilitator_verify_rejected");
      }
      order = await this.store.transition(order, "VERIFIED", "recovered_facilitator_verified");
    }
    if (order.state !== "VERIFIED") return order;
    if (await this.store.listingSettlementFrozen(order.listingManifestHash, order.orderId)) return order;
    await this.screenParticipants(listing, getAddress(order.payer!));
    if (await this.evidence.authorizationUsed(
      getAddress(listing.commitment.payload.canonicalToken),
      getAddress(order.payer!),
      this.paymentNonce(order),
    )) {
      return this.store.transition(
        order,
        "EXTERNAL_OR_UNPROVEN_DEPOSIT",
        "authorization_consumed_before_recovered_facilitator_egress",
      );
    }
    let mayInvokeFacilitator: boolean;
    try { mayInvokeFacilitator = await this.journal.markSettleInvoked(order.orderId); }
    catch (error) {
      if (error instanceof Error && ["SALE_SUSPENDED", "AUTHORIZATION_PARKED"].includes(error.message)) return order;
      throw error;
    }
    order = await this.store.transition(order, "SETTLE_INVOKED", "recovered_settle_invocation_persisted");
    if (!mayInvokeFacilitator) {
      return this.store.transition(order, "SETTLEMENT_AMBIGUOUS", "settle_invocation_outcome_unknown");
    }
    let settlement;
    try {
      settlement = await this.withRailFence(() => this.facilitator.settle(facilitatorDiscoveryPayment(this.appConfig, listing, payment), requirements));
    } catch (error) {
      logger.warn("facilitator settle failed during recovery", {
        orderId: order.orderId,
        intentId: order.intentId,
        facilitatorFailure: facilitatorFailureSummary(error),
      });
      return this.store.transition(order, "SETTLEMENT_AMBIGUOUS", "recovered_settle_response_unknown");
    }
    if (
      !settlement.success || !/^0x[0-9a-fA-F]{64}$/.test(settlement.transaction) ||
      !settlement.payer || getAddress(settlement.payer) !== getAddress(order.payer!) ||
      settlement.network !== this.appConfig.x402Network
    ) return this.store.transition(
      order,
      "SETTLEMENT_FAILED",
      "recovered_facilitator_settlement_failed",
    );
    const transactionHash = settlement.transaction as Hex;
    await this.journal.recordSettlement(order.orderId, canonicalHash(settlement), transactionHash);
    return this.store.transition(
      order,
      "FACILITATOR_CONFIRMED",
      "recovered_facilitator_settlement_confirmed",
      { settlementTxHash: transactionHash },
    );
  }

  /**
   * A dispatched order's fulfillment duration: never below its checkout
   * snapshot or a longer duration already recorded for it, raised by the
   * listing that services it now when the catalog can say (paused sales and
   * retained versions included). A raise is recorded under the order's
   * version and lease fence before the deadline relies on it, so a later
   * shorter listing, missing listing or failed lookup cannot retract it.
   */
  private async fulfillmentDuration(
    order: StandardOrderRecord,
  ): Promise<{ order: StandardOrderRecord; seconds: number }> {
    const snapshot = order.listing.deadlinePolicy?.fulfillmentSeconds;
    const floor = Math.max(
      typeof snapshot === "number" && Number.isSafeInteger(snapshot) && snapshot > 0 ? snapshot : 0,
      order.effectiveFulfillmentSeconds ?? 0,
    );
    let current: number | null = null;
    try {
      current = await this.catalog.servicingFulfillmentSeconds(order);
    } catch (error) {
      logger.warn("current fulfillment policy unavailable; the recorded duration applies", {
        orderId: order.orderId, error,
      });
    }
    if (current !== null && current > floor) {
      const extended = await this.store.extendFulfillment(order, current);
      logger.info("order fulfillment duration extended", {
        orderId: order.orderId, fulfillmentSeconds: current, previousSeconds: floor,
      });
      return { order: extended, seconds: current };
    }
    if (floor === 0) throw new Error("Dispatched order has no fulfillment duration");
    return { order, seconds: floor };
  }

  private async resumePaidOrder(initial: StandardOrderRecord): Promise<void> {
    await this.assertRailFence();
    // The order's lease keeps every other driver off it; orders of one
    // listing recover side by side.
    let order = await this.store.findById(initial.orderId);
    if (!order || ![
      "ATTEMPT_OPENED", "VERIFIED", "VERIFY_REJECTED", "SETTLE_INVOKED",
      "FACILITATOR_CONFIRMED", "SETTLEMENT_AMBIGUOUS", "SETTLEMENT_FAILED",
      "EXTERNAL_OR_UNPROVEN_DEPOSIT", "DEPOSIT_FINAL", "RELEASE_FINAL",
      "DISPATCH_STARTED", "DISPATCH_AMBIGUOUS", "DISPATCHED", "INPUT_REQUIRED",
      "PROVIDER_FAILED",
    ].includes(order.state)) return;
    const listing = order.listing;
    if (order.state === "PROVIDER_FAILED") {
      await this.store.markOperationsPoll(order.orderId);
      const claim = await this.journal.dispatchClaim(order.orderId);
      if (claim) await this.dispatcher.reconcile(order, listing, canonicalHash(claim.dispatch));
      return;
    }
    order = await this.resumePreSettlement(order, listing);
    if (["NOT_SETTLED", "LEGAL_HOLD"].includes(order.state)) return;
    if (["DISPATCHED", "INPUT_REQUIRED"].includes(order.state)) {
      const claim = await this.journal.dispatchClaim(order.orderId);
      if (!claim) throw new Error("Dispatch recovery is missing its persisted claim");
      const resolvedAt = await this.journal.dispatchResolvedAt(order.orderId) ?? order.updatedAt;
      let reconciliationError: unknown;
      let reconciliationFailed = false;
      try {
        order = await this.dispatcher.reconcile(
          order,
          listing,
          canonicalHash(claim.dispatch),
        );
        if (["FULFILLED", "PROVIDER_FAILED"].includes(order.state)) return;
      } catch (error) {
        reconciliationFailed = true;
        reconciliationError = error;
      }
      const cached = await this.store.loadOperations(order.orderId);
      // A signed completion is stored before its transition, which a request
      // can lose to a fence or a failure. While the provider gives no answer
      // it stands for the task it names, so an outage cannot run a completed
      // order into its deadline. Any answer the provider does give decides
      // instead: a rejected one keeps its error and an active one keeps the
      // order open. A stored failure waits for the deadline.
      const stored = cached?.originalTerminal?.payload;
      if (
        reconciliationError instanceof ProviderDispatchStatusUnavailable &&
        stored?.state === "completed" && stored.taskId === order.providerTaskId
      ) {
        await this.store.transition(order, "FULFILLED", "stored_provider_completion");
        logger.warn("order fulfilled from its stored completion during a dispatch status outage", {
          orderId: order.orderId, from: order.state, error: reconciliationError,
        });
        return;
      }
      const clock = fulfillmentClock(cached?.operations ?? null, listing.purchaseReadiness === "payer_dns",
        Math.floor(Date.now()/1000), cached?.accumulatedWaitSeconds ?? 0, cached?.verifiedAt ?? 0);
      if (clock.waiting) {
        if (clock.stale) await this.incidents.record({
          kind: "provider_wait_progress_stale", orderId: order.orderId, state: order.state,
        });
        return;
      }
      // The deadline runs from the original dispatch resolution. Only its
      // duration can grow; provider identity and every other order term
      // continue to come from the checkout snapshot.
      const fulfillment = await this.fulfillmentDuration(order);
      order = fulfillment.order;
      const deadline = resolvedAt.getTime() + (fulfillment.seconds + clock.excludedSeconds) * 1_000;
      if (Date.now() >= deadline) {
        await this.store.transition(order, "PROVIDER_FAILED", "signed_provider_deadline_elapsed");
      } else if (reconciliationFailed) {
        throw reconciliationError;
      }
      return;
    }
    const authenticatedSettlement = await this.journal.settlementRecord(order.orderId);
    if (
      authenticatedSettlement &&
      (["SETTLE_INVOKED", "SETTLEMENT_AMBIGUOUS"].includes(order.state) ||
        (order.state === "EXTERNAL_OR_UNPROVEN_DEPOSIT" &&
          order.settlementTxHash === authenticatedSettlement.transactionHash))
    ) {
      order = await this.store.transition(
        order,
        "FACILITATOR_CONFIRMED",
        "persisted_authenticated_settlement_response_recovered",
        { settlementTxHash: authenticatedSettlement.transactionHash },
      );
    }
    const unconfirmedStates = [
      "ATTEMPT_OPENED", "VERIFIED", "VERIFY_REJECTED", "SETTLE_INVOKED",
      "SETTLEMENT_AMBIGUOUS", "SETTLEMENT_FAILED", "EXTERNAL_OR_UNPROVEN_DEPOSIT",
    ];
    if (unconfirmedStates.includes(order.state)) {
      const nonce = this.paymentNonce(order);
      if (!order.depositEvidenceHash) {
        const transactionHash = await this.evidence.findSettlementTransaction({
          listing,
          payer: getAddress(order.payer!),
          nonce,
        });
        if (transactionHash) {
          try {
            const externalDeposit = await this.evidence.proveDeposit({
              order,
              listing,
              transactionHash,
              paymentNonce: nonce,
            });
            await this.journal.recordEvidence(
              order.orderId,
              "deposit",
              externalDeposit,
              this.appConfig.chainId,
            );
            const proven = {
              settlementTxHash: transactionHash,
              depositEvidenceHash: externalDeposit.evidenceHash,
            };
            order = order.state === "EXTERNAL_OR_UNPROVEN_DEPOSIT"
              ? await this.store.transition(
                order,
                "DEPOSIT_FINAL",
                "proven_deposit_accepted_as_settlement",
                proven,
              )
              : await this.store.transition(
                order,
                "EXTERNAL_OR_UNPROVEN_DEPOSIT",
                "exact_deposit_without_authenticated_facilitator_success",
                proven,
              );
          } catch (error) {
            if (Date.now() < order.updatedAt.getTime() +
              listing.deadlinePolicy.settlementEvidenceSeconds * 1_000) throw error;
            await this.store.transition(order, "LEGAL_HOLD", "unproven_external_deposit_evidence_deadline", {
              encryptedPaymentPayload: null,
            });
            return;
          }
        } else if (order.state === "EXTERNAL_OR_UNPROVEN_DEPOSIT") {
          // The authorization was seen consumed before facilitator egress
          // but its transfer is not discoverable yet; hold the evidence
          // window before parking the order.
          if (Date.now() < order.updatedAt.getTime() +
            listing.deadlinePolicy.settlementEvidenceSeconds * 1_000) {
            throw new Error("External deposit transaction is not yet discoverable");
          }
          await this.store.transition(order, "LEGAL_HOLD", "captured_settlement_evidence_unavailable", {
            encryptedPaymentPayload: null,
          });
          return;
        } else {
          if (await this.releaseSales.isParked(order.orderId)) {
            const terminal = await this.evidence.proveAuthorizationUnpaid({
              token: getAddress(listing.commitment.payload.canonicalToken), payer: getAddress(order.payer!),
              nonce, validBefore: this.paymentAuthorizationValidBefore(order),
              fromBlock: BigInt(listing.manifest.payload.splitterActivationBlockNumber) + 1n,
              onObserved: observation => this.releaseSales.recordObservation(order!.orderId, observation),
            });
            if (!terminal) return;
            await this.releaseSales.recordFinality(order.orderId, terminal);
            await this.store.transition(order, "NOT_SETTLED", "parked_authorization_finalized_unpaid", { encryptedPaymentPayload: null });
            return;
          }
          const finalNoCaptureAt = this.finalNoCaptureAtMs(this.paymentAuthorizationValidBefore(order));
          if (Date.now() < finalNoCaptureAt) {
            // While sales are paused or a signer is unhealthy, an unsettled
            // authorization is expected: a claimed one waits to be submitted,
            // a submitted one keeps being reconciled. Nothing to report yet.
            if (!this.signerHealth() || !(await this.salesOutage.status()).salesOpen) return;
            throw new Error("Settlement authorization is not final");
          }
          if (await this.settlementCaptured(order)) {
            if (Date.now() < order.updatedAt.getTime() +
              listing.deadlinePolicy.settlementEvidenceSeconds * 1_000) {
              throw new Error("Captured settlement transaction is not yet discoverable");
            }
            await this.store.transition(order, "LEGAL_HOLD", "captured_settlement_evidence_unavailable", {
              encryptedPaymentPayload: null,
            });
            return;
          }
          await this.store.transition(order, "NOT_SETTLED", "independent_chain_observation_no_capture", {
            encryptedPaymentPayload: null,
          });
          return;
        }
      }
      if (order.state === "EXTERNAL_OR_UNPROVEN_DEPOSIT") {
        // The deposit is proven on chain and bound to this order's payer,
        // nonce, splitter and amount: the same evidence the facilitator
        // path relies on. Whether the facilitator's settle response was
        // lost or the payer relayed the authorization themselves, the funds
        // are in the splitter for this order, so it proceeds to release and
        // dispatch instead of parking in LEGAL_HOLD, where it blocked every
        // later purchase of the listing (audit M1, 2026-09-01).
        order = await this.store.transition(
          order,
          "DEPOSIT_FINAL",
          "proven_deposit_accepted_as_settlement",
        );
      }
    }
    let deposit: import("./evidence.js").EvidenceResult;
    if (order.state === "FACILITATOR_CONFIRMED") {
      const nonce = this.paymentNonce(order);
      const transactionHash = order.settlementTxHash ?? authenticatedSettlement?.transactionHash;
      if (!transactionHash) throw new Error("Authenticated settlement transaction is unavailable");
      try {
        deposit = await this.evidence.proveDeposit({
          order,
          listing,
          transactionHash,
          paymentNonce: nonce,
        });
      } catch (error) {
        if (Date.now() < order.updatedAt.getTime() + listing.deadlinePolicy.settlementEvidenceSeconds * 1_000) throw error;
        await this.store.transition(order, "LEGAL_HOLD", "signed_deposit_evidence_deadline_elapsed", {
          encryptedPaymentPayload: null,
        });
        return;
      }
      await this.journal.recordEvidence(order.orderId, "deposit", deposit, this.appConfig.chainId);
      order = await this.store.transition(order, "DEPOSIT_FINAL", "deposit_evidence_recovered", {
        settlementTxHash: transactionHash,
        depositEvidenceHash: deposit.evidenceHash,
      });
    } else {
      deposit = await this.journal.loadEvidence(order.orderId, "deposit");
    }
    if (order.state === "DEPOSIT_FINAL") {
      try {
        const depositOrder = order;
        const release = await this.evidence.releaseAndProve({
          order: depositOrder, listing, deposit, fence: work => this.withRailFence(work),
        });
        await this.journal.recordEvidence(order.orderId, "release", release, this.appConfig.chainId);
        const reputation = await buildReputationRegistration({
          order,
          listing,
          deposit,
          releaseEvidenceHash: release.evidenceHash,
          config: this.railConfig,
          chainId: this.appConfig.chainId,
          marketplaceContracts: this.appConfig.marketplaceContracts,
          evidence: this.evidence,
        });
        order = await this.store.transition(order, "RELEASE_FINAL", "release_evidence_recovered", {
          releaseTxHash: release.transactionHash,
          releaseEvidenceHash: release.evidenceHash,
          providerNetAmount: release.providerNetAmount.toString(),
          daskiCommissionAmount: release.daskiCommissionAmount.toString(),
          encryptedPaymentPayload: null,
        }, {
          kind: "register",
          logicalKey: order.orderKey,
          ...reputation,
        });
      } catch (error) {
        if (Date.now() < order.updatedAt.getTime() + listing.deadlinePolicy.releaseEvidenceSeconds * 1_000) throw error;
        await this.store.transition(order, "LEGAL_HOLD", "signed_release_evidence_deadline_elapsed", {
          encryptedPaymentPayload: null,
        });
        return;
      }
    }
    if (["RELEASE_FINAL", "DISPATCH_STARTED", "DISPATCH_AMBIGUOUS"].includes(order.state)) {
      const release = await this.journal.loadEvidence(order.orderId, "release");
      const confirmationHash = await this.journal.settlementResponseHash(order.orderId);
      await this.dispatch(
        order,
        listing,
        order.canonicalRequest,
        confirmationHash,
        { deposit, release },
      );
    }
  }

  listing(providerAgentId: string, outcomeId: string): Promise<StandardListing> {
    return this.catalog.listing(providerAgentId, outcomeId);
  }

  private verifyListingIdentity(listing: StandardListing): Promise<void> {
    return this.catalog.verifyListingIdentity(listing);
  }

  listOutcomes(): Promise<PublicOutcomeV1[]> {
    return this.catalog.listOutcomes();
  }

  async publicOpenApi() {
    return discoveryOpenApi({ publicUrl: this.appConfig.publicUrl, docsUrl: this.appConfig.docsUrl,
      version: GATEWAY_VERSION, outcomes: await this.catalog.discoveryOutcomes() });
  }

  publicOutcomes(): Promise<PublicOutcomeV1[]> {
    return this.catalog.publicOutcomes();
  }

  /** Time of the last successful public reputation projection refresh. */
  publicProjectionRefreshedAt(): Date | null {
    return this.reputationReader.refreshedAt();
  }

  private async warmPublicProjection(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), PROJECTION_WARMUP_TIMEOUT_MS);
      timer.unref();
    });
    try {
      const outcome = await Promise.race([
        this.catalog.publicOutcomes().then(() => "warm" as const),
        timeout,
      ]);
      if (outcome === "timeout") {
        logger.warn("public reputation projection warm-up is still running; early requests wait on it");
      }
    } catch (error) {
      logger.warn("public reputation projection warm-up failed; the first request computes it", {
        error,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  searchOutcomes(filters: {
    text?: string;
    providerAgentId?: string;
    categoryFamily?: string;
    serviceType?: string;
    jurisdiction?: string;
    pricingMode?: "fixed" | "dynamic";
    persistentAsset?: boolean;
    limit: number;
  }): Promise<PublicOutcomeSummaryV1[]> {
    return this.catalog.searchOutcomes(filters);
  }

  searchVocabulary(): Promise<CatalogSearchVocabularyV1> {
    return this.catalog.searchVocabulary();
  }

  getOutcome(providerAgentId: string, outcomeId: string): Promise<PublicOutcomeDetailV1> {
    return this.catalog.getOutcome(providerAgentId, outcomeId);
  }

  issueWalletChallenge(args: {
    action: "list-orders" | "get-buyer-reputation" | "list-assets";
    payer: string;
    request: unknown;
    absoluteResourceUri: string;
    clientKey?: string;
  }) {
    return this.walletStore.issue({
      ...args,
      clientKey: args.clientKey ?? activeRequestKey("unknown"),
    });
  }

  listWalletOrders(args: {
    payer: string;
    limit: number;
    cursor: string | null;
    paymentIdentifier?: string | null;
    authorization: WalletAuthorizationTransport;
  }) {
    return this.walletQueries.listOrders(args);
  }

  getWalletReputation(args: {
    payer: string;
    authorization: WalletAuthorizationTransport;
  }) {
    return this.walletQueries.getReputation(args);
  }

  listWalletAssets(args: {
    payer: string;
    providerAgentId: string | null;
    limit: number;
    cursor: string | null;
    authorization: WalletAuthorizationTransport;
  }) {
    return this.assetFederation.listAssets(args);
  }

  issueAssetActionChallenge(args: {
    payer: string;
    providerAgentId: string;
    actionId: string;
    providerAssetId: string;
    input: Record<string, unknown>;
    absoluteResourceUri: string;
    clientKey?: string;
  }) {
    return this.assetActions.issue({
      ...args,
      clientKey: args.clientKey ?? activeRequestKey("unknown"),
    });
  }

  performAssetAction(args: {
    payer: string;
    providerAgentId: string;
    actionId: string;
    providerAssetId: string;
    input: Record<string, unknown>;
    authorization: WalletAuthorizationTransport;
  }) {
    return this.assetActions.perform(args);
  }

  /** A paid order's receipt, or null while it cannot be signed: the read still answers. */
  private async receiptOrPending(order: StandardOrderRecord) {
    try {
      return await this.signedReceipt(order);
    } catch (error) {
      if (!(error instanceof SignerUnavailable || error instanceof SignerRefused)) throw error;
      logger.warn("order receipt pending: gateway signer unavailable", { orderId: order.orderId, code: error.name });
      return null;
    }
  }

  async signedReceipt(order: StandardOrderRecord) {
    if (
      !order.payer || !order.authorizationKey || !order.paymentPayloadHash ||
      !order.providerNetAmount || !order.daskiCommissionAmount ||
      !order.settlementTxHash || !order.depositEvidenceHash ||
      !order.releaseTxHash || !order.releaseEvidenceHash
    ) return null;
    const [facilitatorConfirmationHash, deposit, release] = await Promise.all([
      this.journal.settlementResponseHash(order.orderId),
      this.journal.loadEvidence(order.orderId, "deposit"),
      this.journal.loadEvidence(order.orderId, "release"),
    ]);
    if (
      deposit.transactionHash !== order.settlementTxHash ||
      deposit.evidenceHash !== order.depositEvidenceHash ||
      release.transactionHash !== order.releaseTxHash ||
      release.evidenceHash !== order.releaseEvidenceHash ||
      release.providerNetAmount.toString() !== order.providerNetAmount ||
      release.daskiCommissionAmount.toString() !== order.daskiCommissionAmount
    ) throw standardRailError("INTERNAL_ERROR", {
        phase: "dispatch",
        internalMessage: "Persisted receipt evidence does not match the order",
      });
    const payload: StandardRailReceiptV2 = {
      orderId: order.orderId,
      state: "RELEASE_FINAL",
      payer: order.payer,
      providerAgentId: order.providerAgentId,
      outcomeId: order.outcomeId,
      bindingProfile: order.bindingProfile,
      activeRailProfileHash: this.railProfileHash,
      listingManifestHash: order.listingManifestHash,
      providerOfferHash: order.providerOfferHash,
      quoteHash: order.quoteHash,
      canonicalRequestHash: order.canonicalRequestHash,
      orderNonce: order.orderNonce,
      authorizationKey: order.authorizationKey,
      paymentPayloadHash: order.paymentPayloadHash,
      grossAmount: order.grossAmount,
      providerNetAmount: order.providerNetAmount,
      daskiCommissionAmount: order.daskiCommissionAmount,
      facilitatorConfirmationHash,
      settlementTxHash: order.settlementTxHash,
      depositEvidenceHash: deposit.evidenceHash,
      depositBlockNumber: deposit.blockNumber.toString(),
      depositBlockHash: deposit.blockHash,
      depositTransactionIndex: deposit.transactionIndex,
      depositLogIndex: deposit.logIndex,
      releaseTxHash: order.releaseTxHash,
      releaseEvidenceHash: release.evidenceHash,
      releaseBlockNumber: release.blockNumber.toString(),
      releaseBlockHash: release.blockHash,
      releaseTransactionIndex: release.transactionIndex,
      releaseLogIndex: release.logIndex,
      releaseSequence: release.releaseSequence.toString(),
    };
    const existing = await this.store.loadReceipt(order.orderId);
    if (existing) {
      if (
        existing.environment !== this.railConfig.environment ||
        existing.chainId !== this.appConfig.chainId || existing.audience !== order.payer ||
        existing.signerKeyId !== "gateway-receipt" ||
        canonicalHash(existing.payload) !== canonicalHash(payload)
      ) throw standardRailError("INTERNAL_ERROR", {
        phase: "dispatch",
        internalMessage: "Persisted StandardRailReceiptV2 does not match the order",
      });
      return existing;
    }
    const now = Math.floor(Date.now() / 1_000);
    const receipt = await signEnvelope<StandardRailReceiptV2, 2>({
      artifactType: "StandardRailReceiptV2",
      schemaVersion: 2,
      environment: this.railConfig.environment,
      chainId: this.appConfig.chainId,
      audience: order.payer ?? this.railConfig.gatewayAudience,
      signerKeyId: "gateway-receipt",
      account: this.railConfig.signers.artifact("gateway-receipt").account,
      issuedAt: now,
      validBefore: Math.floor(order.expiresAt.getTime() / 1_000) + 31_536_000,
      payload,
    });
    return this.store.persistReceipt(order.orderId, receipt);
  }

  async submissionStatus(order: StandardOrderRecord) {
    const parked = await this.releaseSales.parkedStatus(order.orderId);
    if (!parked) return null;
    return {
      gatewaySubmission: "stopped",
      payment: order.depositEvidenceHash ? "observed" : parked.finality_evidence ? "finalized-unpaid" : "not-observed",
      observedAt: parked.observed_at?.toISOString() ?? null,
      observation: parked.observation,
      authorizationValidBefore: order.encryptedPaymentPayload ? this.paymentAuthorizationValidBefore(order)
        : (parked.observation as { validBefore?: number } | null)?.validBefore ?? null,
      message: order.depositEvidenceHash ? "Payment observed; the original order remains recoverable."
        : parked.finality_evidence ? "Finalized evidence proves this authorization unpaid."
          : "Payment not yet confirmed; gateway submission is stopped. The authorization can still be relayed before expiry unless canceled or consumed.",
    };
  }

  async purchaseReceipts(order: StandardOrderRecord) {
    const receipt = await this.signedReceipt(order);
    if (!receipt || !order.payer || !order.settlementTxHash) {
      return { receipt, x402OfferReceipt: null, x402PaymentResponse: null };
    }
    const x402OfferReceipt = await createX402OfferReceipt({
      account: this.railConfig.signers.artifact("gateway-receipt").account,
      network: this.appConfig.x402Network,
      resourceUrl: order.listing.commitment.payload.absoluteResourceUri,
      payer: order.payer,
      issuedAt: receipt.issuedAt,
      transaction: order.settlementTxHash,
    });
    return {
      receipt,
      x402OfferReceipt,
      x402PaymentResponse: x402PaymentResponse({
        receipt: x402OfferReceipt,
        network: this.appConfig.x402Network,
        payer: order.payer,
        transaction: order.settlementTxHash,
      }),
    };
  }

  async issueActionChallenge(args: {
    handle: string;
    action: OrderAction;
    request: Record<string, unknown>;
    clientKey?: string;
  }): Promise<Record<string, unknown>> {
    validateSupportRequest(args.action, args.request);
    await this.assertRailFence();
    const order = await this.store.findByHandle(args.handle);
    const now = Math.floor(Date.now() / 1_000);
    const validBefore = now + 300;
    const nonce = `0x${randomBytes(32).toString("hex")}` as Hex;
    const absoluteResourceUri =
      `${this.appConfig.publicUrl.replace(/\/$/, "")}/orders/${encodeURIComponent(args.handle)}/actions/${args.action}`;
    const requestHash = canonicalHash(args.request);
    const orderId = order?.payer ? order.orderId : this.syntheticOrderId(args.handle);
    await this.journal.issueActionChallenge({
      orderId: order?.payer ? order.orderId : null,
      action: args.action,
      requestHash,
      absoluteResourceUri,
      nonce,
      issuedAt: now,
      validBefore,
      clientKeyHash: createHmac("sha256", this.railConfig.encryptionKey)
        .update("wallet-challenge-client\0")
        .update(args.clientKey ?? activeRequestKey("unknown"))
        .digest(),
      outstandingGlobal: this.railConfig.abuse.walletChallengesOutstandingGlobal,
    });
    const challenge: OrderActionChallenge = {
      orderId,
      action: args.action,
      method: "POST",
      absoluteResourceUri,
      requestHash,
      nonce,
      issuedAt: now,
      validBefore,
    };
    return orderActionChallengeIssued({
      challenge,
      chainId: this.appConfig.chainId,
      gatewayAudience: this.railConfig.gatewayAudience,
    });
  }

  private syntheticOrderId(handle: string): string {
    const digest = createHmac("sha256", this.railConfig.encryptionKey)
      .update("missing-order-challenge\0")
      .update(handle)
      .digest("hex")
      .slice(0, 32);
    const hex = `${digest.slice(0, 12)}4${digest.slice(13, 16)}8${digest.slice(17)}`;
    return `ord_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  async performAction(args: {
    handle: string;
    action: OrderAction;
    request: Record<string, unknown>;
    authorization?: {
      orderId: string;
      action: string;
      method: "POST";
      absoluteResourceUri: string;
      requestHash: Hex;
      nonce: Hex;
      issuedAt: number;
      validBefore: number;
      signature: Hex;
    };
    readCapability?: string;
  }): Promise<unknown> {
    validateSupportRequest(args.action, args.request);
    await this.assertRailFence();
    const order = await this.store.findByHandle(args.handle);
    if (!order || !order.payer) {
      throw standardRailError("WALLET_AUTHORIZATION_INVALID");
    }
    if (Boolean(args.authorization) === Boolean(args.readCapability)) {
      throw standardRailError("WALLET_AUTHORIZATION_INVALID", {
        message: "Provide exactly one of authorization or readCapability",
      });
    }

    const requestHash = canonicalHash(args.request);
    const expectedUri =
      `${this.appConfig.publicUrl.replace(/\/$/, "")}/orders/${encodeURIComponent(args.handle)}/actions/${args.action}`;
    let authorizationHash: Hex;
    let providerAuthorization: unknown;
    let verifiedVia: "recovery" | "erc1271" | null = null;
    if (args.readCapability) {
      if (args.action !== "status" && args.action !== "artifact") {
        throw standardRailError("WALLET_AUTHORIZATION_INVALID", {
          message: "Read capabilities authorize only status and artifact actions",
        });
      }
      verifyReadCapability({
        key: this.railConfig.encryptionKey,
        token: args.readCapability,
        orderId: order.orderId,
        payer: order.payer,
        audience: this.railConfig.gatewayAudience,
        capabilityEpoch: order.capabilityEpoch,
        requiredScope: args.action,
      });
      providerAuthorization = { type: "DaskiReadCap", scope: args.action };
      authorizationHash = canonicalHash(providerAuthorization);
    } else {
      const authorization = args.authorization!;
      const now = Math.floor(Date.now() / 1_000);
      if (
        authorization.issuedAt > now + 30 ||
        authorization.validBefore <= now ||
        authorization.validBefore > now + 300
      ) {
        throw standardRailError("WALLET_AUTHORIZATION_INVALID", {
          message: "Order action authorization is expired",
        });
      }
      if (
        authorization.orderId !== order.orderId || authorization.action !== args.action ||
        authorization.method !== "POST" || authorization.absoluteResourceUri !== expectedUri ||
        authorization.requestHash !== requestHash
      ) {
        throw standardRailError("WALLET_AUTHORIZATION_INVALID", {
          message: "Order action authorization binding is invalid",
        });
      }
      const signRequest = orderActionSignRequest({
        challenge: {
          orderId: authorization.orderId,
          action: args.action,
          method: authorization.method,
          absoluteResourceUri: authorization.absoluteResourceUri,
          requestHash,
          nonce: authorization.nonce,
          issuedAt: authorization.issuedAt,
          validBefore: authorization.validBefore,
        },
        chainId: this.appConfig.chainId,
        gatewayAudience: this.railConfig.gatewayAudience,
      });
      // The challenge is read before anything is spent on the signature
      // (spec B2.1): an unknown, consumed, or expired nonce is refused before
      // the admission and the RPC a contract-account verification costs.
      try {
        await this.journal.assertActionChallengeOpen({
          orderId: order.orderId,
          action: args.action,
          requestHash,
          absoluteResourceUri: authorization.absoluteResourceUri,
          nonce: authorization.nonce,
          issuedAt: authorization.issuedAt,
          validBefore: authorization.validBefore,
        });
      } catch (error) {
        throw await this.refuseActionChallenge(order, args.action, authorization.nonce, error);
      }
      // Verified with no lock or connection held; the nonce is consumed only
      // afterwards, in its own short transaction.
      const verification = await this.payerSignature.verifyPayerTypedData({
        payer: getAddress(order.payer),
        typedData: {
          ...signRequest,
          message: {
            ...signRequest.message,
            issuedAt: BigInt(signRequest.message.issuedAt),
            validBefore: BigInt(signRequest.message.validBefore),
          },
        },
        signature: authorization.signature,
        context: { field: "authorization.signature", phase: "lifecycle_auth" },
      });
      verifiedVia = verification.verifiedVia;
      if (args.action === "confirmation" || args.action === "revoke-confirmation") {
        await this.confirmations.assertReady(order);
      }
      try {
        await this.journal.consumeActionChallenge({
          orderId: order.orderId,
          action: args.action,
          requestHash,
          absoluteResourceUri: authorization.absoluteResourceUri,
          nonce: authorization.nonce,
          issuedAt: authorization.issuedAt,
          validBefore: authorization.validBefore,
          payerRate: ["confirmation", "revoke-confirmation"].includes(args.action)
            ? {
                scope: "wallet-state-change",
                maximum: this.railConfig.abuse.assetStateChangesPerPayerPerMinute,
              }
            : undefined,
        });
      } catch (error) {
        throw await this.refuseActionChallenge(order, args.action, authorization.nonce, error);
      }
      providerAuthorization = authorization;
      authorizationHash = canonicalHash(authorization);
    }

    if (args.action === "grant-read") {
      return {
        ...issueReadCapability({
          key: this.railConfig.encryptionKey,
          orderId: order.orderId,
          payer: order.payer,
          audience: this.railConfig.gatewayAudience,
          capabilityEpoch: order.capabilityEpoch,
          ttlSeconds: this.railConfig.orderReadCapTtlSeconds,
        }),
        orderHandle: args.handle,
      };
    }
    if (args.action === "confirmation" || args.action === "revoke-confirmation") {
      if (!verifiedVia) throw standardRailError("WALLET_AUTHORIZATION_INVALID");
      // The capability epoch moves only when the finalized confirmation state
      // changes (spec B7), which the confirmation flow reports itself; a
      // prepared or queued submission changes nothing yet.
      const outcome = await this.confirmations.handle(order, args.action, args.request, { verifiedVia });
      return outcome.result;
    }
    if (args.action === "status" && !order.providerTaskId) {
      return {
        orderHandle: args.handle,
        state: order.state,
        orderKey: order.orderKey,
        receipt: await this.receiptOrPending(order),
        confirmationFinal: await this.confirmationState.stored(order.orderId),
      };
    }
    if (args.action === "artifact" && !order.providerTaskId) throw artifactWithoutProviderTask(order.state);
    if (!order.providerTaskId) throw standardRailError("INTERNAL_ERROR", {
        phase: "dispatch",
        internalMessage: "PROVIDER_TASK_NOT_AVAILABLE",
      });
    // A status read the provider already answered, with nothing changed since,
    // is answered again without signing a new lifecycle grant (see
    // statusAnswerCache.ts). Any other action may change the answer.
    const statusReadVia = args.readCapability ? "read-capability" as const : "payer" as const;
    if (args.action === "status") {
      const reused = await this.reusableStatusAnswer(order, requestHash, statusReadVia);
      if (reused) return this.lifecycleAnswer(order, reused, "status", args.handle, null);
    } else {
      this.statusAnswers.forget(order.orderId);
    }
    const listing = order.listing;
    const grantIssuedAt = Math.floor(Date.now() / 1_000);
    const lifecycleGrant = await signEnvelope({
      artifactType: "ProviderLifecycleGrantV1",
      environment: this.railConfig.environment,
      chainId: this.appConfig.chainId,
      audience: listing.providerControlProfile.payload.providerAudience,
      signerKeyId: "gateway-lifecycle",
      account: this.railConfig.signers.artifact("gateway-lifecycle").account,
      issuedAt: grantIssuedAt,
      validBefore: grantIssuedAt + 120,
      payload: {
        orderId: order.orderId,
        providerTaskId: order.providerTaskId,
        action: args.action,
        requestHash,
        authorizationHash,
        payer: order.payer,
      },
    });
    const response = await this.providerFetch(
      listing,
      listing.providerControlProfile.payload.lifecycleUrl,
      {
        method: "POST",
        headers: { ...PROVIDER_LIFECYCLE_HEADERS },
        body: JSON.stringify({
          orderId: order.orderId,
          providerTaskId: order.providerTaskId,
          action: args.action,
          request: args.request,
          authorization: providerAuthorization,
          grant: lifecycleGrant,
          payer: order.payer,
          gatewayAudience: this.railConfig.gatewayAudience,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(Math.min(
          this.railConfig.dispatchTimeoutMs,
          listing.providerControlProfile.payload.timeoutMs,
        )),
      },
    );
    if (!response.ok) {
      const refusal = await providerLifecycleRefusal(args.action, response, { readCapability: Boolean(args.readCapability) });
      // The provider says only that there is no artifact; where the order's
      // delivery stands is the gateway's own state to say.
      throw refusal.code === "ARTIFACT_NOT_AVAILABLE" ? artifactNotAvailable(order.state) : refusal;
    }
    const providerResult = await readBoundedJson(
      response,
      listing.providerControlProfile.payload.maxResponseBytes,
    );
    const result = await this.applyLifecycleResult(
      order,
      listing,
      providerResult,
      args.action as "status" | "input" | "cancel" | "artifact" | "support",
      args.handle,
      args.request,
      Boolean(args.readCapability),
    );
    const orderState = (result as { orderState?: unknown }).orderState;
    const providerState = (result as { state?: unknown }).state;
    const revision = answerRevision(providerResult);
    // Only an answer the order has caught up with is served again: one whose
    // transition lost to a fence or a concurrent driver must reach the next
    // read's applyLifecycleResult, which moves the order then.
    if (args.action === "status" && typeof orderState === "string" && revision !== null &&
        !providerStateAhead(providerState, orderState)) {
      this.statusAnswers.remember(order.orderId, {
        providerTaskId: order.providerTaskId,
        requestHash,
        via: statusReadVia,
        capabilityEpoch: order.capabilityEpoch,
        response: providerResult as Record<string, unknown>,
        revision,
        orderState,
      });
    } else {
      this.statusAnswers.forget(order.orderId);
    }
    if (["input", "cancel", "support"].includes(args.action)) {
      await this.store.bumpCapabilityEpoch(order.orderId);
    }
    return result;
  }

  // Created on first use, so a service assembled without its constructor (as
  // unit tests do) still has one.
  private get statusAnswers(): StatusAnswerCache {
    return this.statusAnswerCache ??= new StatusAnswerCache();
  }

  /**
   * The provider's remembered status answer for this order, when it still
   * describes it: asked the same way and with the same kind of authorization,
   * the order's capability epoch unmoved, the order in the state the answer left
   * it in, and the stored operations still at the answer's revision. The
   * recovery worker stores every new revision it hears of, so a change the
   * provider makes ends the reuse at the worker's next check.
   */
  private async reusableStatusAnswer(
    order: StandardOrderRecord, requestHash: Hex, via: StatusReadVia,
  ): Promise<Record<string, unknown> | null> {
    const entry = this.statusAnswers.candidate(order.orderId, {
      providerTaskId: order.providerTaskId!, requestHash, via, orderState: order.state,
      capabilityEpoch: order.capabilityEpoch,
    });
    if (!entry) return null;
    let storedRevision: number | null;
    try {
      storedRevision = (await this.store.loadOperations(order.orderId))?.operations.revision ?? null;
    } catch (error) {
      logger.warn("stored operations unreadable; asking the provider", { orderId: order.orderId, error });
      storedRevision = null;
    }
    if (storedRevision !== entry.revision) {
      this.statusAnswers.forget(order.orderId);
      return null;
    }
    return entry.response;
  }

  /**
   * A provider signature on one of this listing's orders: by the key the
   * version committed, or, after a provider authority switch, by the provider
   * agent's current agent wallet. A wallet that cannot be read now answers as
   * a retryable lifecycle outage; the provider's action may have taken effect,
   * and a read capability is reused, as for the provider's own outage.
   */
  private async providerSigned(
    signer: Hex, listing: StandardListing, committedKey: string, readCapability: boolean,
  ): Promise<boolean> {
    try {
      return await providerSignatureAccepted({
        signer, committedKey, providerAgentId: listing.commitment.payload.providerAgentId, wallets: this.providerWallets,
      });
    } catch (error) {
      throw standardRailError("PROVIDER_LIFECYCLE_UNAVAILABLE", {
        cause: error, ...(readCapability ? { requiresNewSignature: false } : {}),
      });
    }
  }

  private async applyLifecycleResult(
    initial: StandardOrderRecord,
    listing: StandardListing,
    result: unknown,
    action: "status" | "input" | "cancel" | "artifact" | "support",
    handle: string,
    request?: Record<string, unknown>,
    readCapability = false,
  ): Promise<unknown> {
    if (!result || typeof result !== "object") throw standardRailError("INTERNAL_ERROR", {
        phase: "dispatch",
        internalMessage: "PROVIDER_LIFECYCLE_RESPONSE_INVALID",
      });
    const response = result as {
      orderId?: unknown; taskId?: unknown; state?: unknown; result?: unknown;
      operations?: unknown;
      signature?: unknown;
      terminalAttestation?: { payload?: Record<string, unknown>; signature?: unknown };
      inputRequest?: unknown;
      documents?: unknown;
      salesTax?: unknown;
      shipment?: unknown;
    };
    const lifecycleKeys = ["orderId", "taskId", "state", "signature", "operations"];
    if ("result" in response) lifecycleKeys.push("result");
    if ("terminalAttestation" in response) lifecycleKeys.push("terminalAttestation");
    if ("inputRequest" in response) lifecycleKeys.push("inputRequest");
    if ("documents" in response) lifecycleKeys.push("documents");
    if ("salesTax" in response) lifecycleKeys.push("salesTax");
    if ("shipment" in response) lifecycleKeys.push("shipment");
    assertExactKeys(response, lifecycleKeys, "provider lifecycle response");
    operationsSchema.parse(response.operations);
    assertOrderStatusAdditions(response, action, initial.grossAmount);
    if (
      response.orderId !== initial.orderId || response.taskId !== initial.providerTaskId ||
      typeof response.signature !== "string" ||
      !["submitted", "dispatching", "working", "input-required", "completed", "failed", "canceled"]
        .includes(String(response.state))
    ) {
      throw standardRailError("INTERNAL_ERROR", {
        phase: "dispatch",
        internalMessage: "PROVIDER_LIFECYCLE_BINDING_INVALID",
      });
    }
    const { signature, ...signedResponse } = response;
    const authority = await recoverMessageAddress({
      message: { raw: canonicalHash(signedResponse) },
      signature: signature as Hex,
    });
    if (!await this.providerSigned(authority, listing, listing.commitment.payload.providerAuthorityKey, readCapability)) {
      throw standardRailError("INTERNAL_ERROR", {
        phase: "dispatch",
        internalMessage: "PROVIDER_LIFECYCLE_SIGNATURE_INVALID",
      });
    }
    if ((action === "status" || action === "cancel") && "result" in response) {
      throw standardRailError("INTERNAL_ERROR", {
        phase: "dispatch",
        internalMessage: "PROVIDER_LIFECYCLE_UNEXPECTED_CONTENT",
      });
    }
    if (action === "artifact" && !("result" in response)) {
      throw standardRailError("INTERNAL_ERROR", {
        phase: "dispatch",
        internalMessage: "PROVIDER_ARTIFACT_MISSING",
      });
    }
    if (action === "artifact" && response.result && typeof response.result === "object" &&
        "id" in response.result && "status" in response.result &&
        (response.result as { id: unknown }).id !== initial.providerTaskId) {
      throw standardRailError("INTERNAL_ERROR", { internalMessage: "PROVIDER_ARTIFACT_TASK_BINDING_INVALID" });
    }
    if (action === "artifact" && response.state !== "completed" &&
        operationsSchema.parse(response.operations).recovery?.state !== "completed") {
      throw standardRailError("INTERNAL_ERROR", { internalMessage: "PROVIDER_ARTIFACT_NOT_FULFILLED" });
    }
    let deliverables: Deliverable[] | null = null;
    if (action === "support") {
      const support = supportResultSchema.parse(response.result);
      if (support.supportReceipt.requestId !== request?.requestId) {
        throw standardRailError("INTERNAL_ERROR", { internalMessage: "PROVIDER_SUPPORT_RECEIPT_BINDING_INVALID" });
      }
    }
    else if ("result" in response) {
      // The deliverables part is lifted out before the listing's schema sees
      // the result, wherever a provider returns its task (an input answer can
      // complete the order); the raw result, part included, still faces every
      // bound and the passive-output check, and reaches the buyer unchanged.
      // Only an artifact read lists the deliverables.
      const lifted = liftDeliverablesPart(response.result);
      await this.validateResponse(listing, response.result, lifted.contractView);
      if (action === "artifact") deliverables = await this.orderDeliverables(initial, listing, lifted.parts);
    }
    let order = initial;
    if (!["completed", "failed", "canceled"].includes(String(response.state))) {
      await this.store.persistOperations(order.orderId, response.operations, null);
    }
    if (response.state === "input-required" && order.state === "DISPATCHED") {
      order = await this.applyProviderState(order, "INPUT_REQUIRED", "provider_input_required");
    } else if (response.state === "working" && order.state === "INPUT_REQUIRED") {
      order = await this.applyProviderState(order, "DISPATCHED", "provider_input_accepted");
    } else if (["completed", "failed", "canceled"].includes(String(response.state))) {
      const attestation = response.terminalAttestation;
      if (!attestation?.payload || typeof attestation.signature !== "string") {
        throw standardRailError("INTERNAL_ERROR", {
        phase: "dispatch",
        internalMessage: "PROVIDER_TERMINAL_ATTESTATION_MISSING",
      });
      }
      assertExactKeys(attestation, ["payload", "signature"], "provider lifecycle attestation");
      assertExactKeys(
        attestation.payload,
        ["orderId", "taskId", "state", "resultHash", "completedAt"],
        "provider lifecycle attestation payload",
      );
      if (
        typeof attestation.payload.completedAt !== "number" ||
        !Number.isSafeInteger(attestation.payload.completedAt) ||
        attestation.payload.completedAt <= 0 ||
        attestation.payload.completedAt > Math.floor(Date.now() / 1_000) + 30
      ) throw standardRailError("INTERNAL_ERROR", {
        phase: "dispatch",
        internalMessage: "PROVIDER_TERMINAL_ATTESTATION_TIME_INVALID",
      });
      const signer = await recoverMessageAddress({
        message: { raw: canonicalHash(attestation.payload) },
        signature: attestation.signature as Hex,
      });
      if (
        attestation.payload.orderId !== initial.orderId ||
        attestation.payload.taskId !== initial.providerTaskId ||
        attestation.payload.state !== response.state ||
        (action !== "artifact" && action !== "support" && "result" in response &&
          attestation.payload.resultHash !== canonicalHash(response.result)) ||
        !await this.providerSigned(signer, listing, listing.commitment.payload.providerTerminalAttestationKey, readCapability)
      ) throw standardRailError("INTERNAL_ERROR", {
        phase: "dispatch",
        internalMessage: "PROVIDER_TERMINAL_ATTESTATION_INVALID",
      });
      await this.store.persistOperations(order.orderId, response.operations, {
        payload: attestation.payload, signature: attestation.signature,
      });
      if (response.state === "completed" && ["DISPATCHED", "INPUT_REQUIRED"].includes(order.state)) {
        order = await this.applyProviderState(order, "FULFILLED", "provider_terminal_completed");
      } else if (["failed", "canceled"].includes(String(response.state)) && ["DISPATCHED", "INPUT_REQUIRED"].includes(order.state)) {
        order = await this.applyProviderState(order, "PROVIDER_FAILED", "provider_terminal_failed");
      }
    }
    return this.lifecycleAnswer(order, response as Record<string, unknown>, action, handle, deliverables);
  }

  /**
   * Every order action answers with the order handle and the gateway's own
   * order state beside the provider's lifecycle state, so a client can always
   * recover from the handle alone. The gateway's fields are read now, also
   * for a remembered status answer.
   */
  private async lifecycleAnswer(
    order: StandardOrderRecord,
    response: Record<string, unknown>,
    action: "status" | "input" | "cancel" | "artifact" | "support",
    handle: string,
    deliverables: Deliverable[] | null,
  ): Promise<Record<string, unknown>> {
    return {
      ...response,
      orderHandle: handle,
      orderKey: order.orderKey,
      orderState: order.state,
      fulfillmentState: operationsSchema.parse(response.operations).recovery?.state === "completed"
        ? "recovered" : response.state,
      receipt: await this.receiptOrPending(order),
      ...(action === "status"
        ? { confirmationFinal: await this.confirmationState.stored(order.orderId),
            submission: await this.submissionStatus(order) }
        : {}),
      ...(deliverables ? { deliverables } : {}),
    };
  }

  /**
   * The checked deliverables of an artifact read. A bad pointer is dropped
   * and logged, never fatal: the artifact is always listed first. Items are
   * checked against the admission a new asset action would resolve, so the
   * replica activates the current one first, as a challenge does.
   */
  private async orderDeliverables(
    order: StandardOrderRecord,
    listing: StandardListing,
    parts: LiftedDeliverables["parts"],
  ): Promise<Deliverable[]> {
    const providerAgentId = listing.commitment.payload.providerAgentId;
    if (parts.length > 0) {
      try {
        await this.assetActions.activateCurrentAdmissions();
      } catch (error) {
        logger.warn("order deliverables checked against the last activated admission", {
          orderId: order.orderId, providerAgentId, error,
        });
      }
    }
    try {
      const { deliverables, dropped } = checkDeliverables({
        parts,
        providerAgentId,
        definition: (actionId) => this.assetActions.currentDefinition(providerAgentId, actionId),
      });
      if (dropped.length > 0) {
        logger.warn("order deliverables dropped", { orderId: order.orderId, providerAgentId, dropped });
      }
      return deliverables;
    } catch (error) {
      logger.error("order deliverables could not be checked", { orderId: order.orderId, providerAgentId, error });
      return [{ kind: "artifact" }];
    }
  }

  // Moves the order to what the provider just reported. The order was read
  // before the provider call and this request holds no lease, so recovery or
  // another request can move it, or only lease it (a fence bump), meanwhile.
  // The provider's evidence is already stored and recovery reconciles the same
  // provider state, so a fenced-out request answers with the order as it is
  // now rather than reapplying an answer read before the order moved.
  private async applyProviderState(
    order: StandardOrderRecord,
    to: StandardOrderRecord["state"],
    reason: string,
  ): Promise<StandardOrderRecord> {
    try {
      return await this.store.transition(order, to, reason);
    } catch (error) {
      if (!isTransitionConflict(error)) throw error;
      logger.info("order action fenced out of its transition", { orderId: order.orderId, from: order.state, to });
      return await this.store.findById(order.orderId) ?? order;
    }
  }

  async issueChallenge(args: {
    providerAgentId: string;
    outcomeId: string;
    body: unknown;
    payerAddress?: Hex;
  }): Promise<{ handle: string; order: StandardOrderRecord; paymentRequired: PaymentRequired }> {
    await this.salesOutage.assertOpen("challenge");
    this.assertSignersHealthy("challenge");
    await this.assertRailFence();
    const listing = await this.listing(args.providerAgentId, args.outcomeId);
    await this.releaseSales.assertOpen(args.providerAgentId, listing.runtimeCommitmentHash);
    await this.validateRequest(listing, args.body);
    const expectedPayer = args.payerAddress ? getAddress(args.payerAddress).toLowerCase() as Hex : null;
    if (listing.purchaseReadiness === "payer_dns" && !expectedPayer) {
      throw standardRailError("REQUEST_SCHEMA_INVALID", { message: "payerAddress is required for this outcome" });
    }
    const canonicalRequestHash = canonicalHash({
      method: "POST",
      resource: listing.commitment.payload.absoluteResourceUri,
      providerAgentId: args.providerAgentId,
      outcomeId: args.outcomeId,
      body: args.body,
    });
    const listingManifestHash = listing.runtimeCommitmentHash;
    const providerOfferHash = listing.providerIntentHash;
    const railEpoch = this.railConfig.manifest.activeRailProfile.payload.railEpoch;
    const existing = await this.store.findOpenDraft(
      args.providerAgentId,
      args.outcomeId,
      canonicalRequestHash,
      listingManifestHash,
      providerOfferHash,
      railEpoch,
      expectedPayer,
      Math.max(listing.deadlinePolicy.minimumPaymentWindowSeconds, listing.quotePolicy?.minimumPaymentWindowSeconds ?? 0),
    );
    if (existing) {
      return this.challengeResponse(listing, existing.order, existing.handle, args.payerAddress);
    }

    const pricing = await this.resolveGrossAmount(listing, args.body, expectedPayer);
    const now = Math.floor(Date.now() / 1_000);
    const quoteIssuedAt = pricing.issuedAt;
    const minimumPaymentWindowSeconds = Math.max(
      listing.deadlinePolicy.minimumPaymentWindowSeconds,
      listing.quotePolicy?.minimumPaymentWindowSeconds ?? 0,
    );
    const expiresAt = Math.min(
      now + this.railConfig.challengeTtlSeconds,
      now + listing.deadlinePolicy.draftSeconds,
      pricing.validBefore,
    );
    if (expiresAt <= Math.max(now, quoteIssuedAt) + minimumPaymentWindowSeconds) {
      throw standardRailError("CHALLENGE_EXPIRED", {
        serverTime: now,
        logContext: {
          providerAgentId: args.providerAgentId,
          outcomeId: args.outcomeId,
          canonicalRequestHash,
        },
      });
    }
    const grossAmount = pricing.grossAmount;
    const orderNonce = `0x${randomBytes(32).toString("hex")}` as Hex;
    const intentId = `int_${randomUUID()}`;
    const quote = await signEnvelope<QuoteV1>({
      artifactType: "QuoteV1",
      environment: this.railConfig.environment,
      chainId: this.appConfig.chainId,
      audience: this.railConfig.gatewayAudience,
      signerKeyId: "gateway-quote",
      account: this.railConfig.signers.artifact("gateway-quote").account,
      issuedAt: quoteIssuedAt,
      validBefore: expiresAt,
      payload: {
        listingManifestHash,
        providerOfferHash,
        providerQuoteHash: pricing.providerQuoteHash,
        canonicalRequestHash,
        grossAmount,
        token: listing.commitment.payload.canonicalToken,
        splitter: listing.manifest.payload.splitterAddress,
        orderNonce,
        issuedAt: quoteIssuedAt,
        validBefore: expiresAt,
      },
    });
    const created = await this.store.createDraft({
      providerAgentId: args.providerAgentId,
      outcomeId: args.outcomeId,
      bindingProfile: listing.commitment.payload.bindingProfile,
      listingManifestHash,
      providerOfferHash,
      // Persist the exact issued metadata so another replica or a later version
      // validates the same optional extension, without regenerating the envelope.
      listing: { ...listing, bazaarDeclaration: compactBazaarExtension(this.appConfig, listing) },
      quoteHash: canonicalHash(quote),
      quote,
      orderNonce,
      intentId,
      canonicalRequestHash,
      canonicalRequest: args.body,
      grossAmount,
      railEpoch,
      listingEpoch: listing.commitment.payload.listingEpoch,
      expectedPayer,
      expiresAt: new Date(expiresAt * 1_000),
    });
    return this.challengeResponse(listing, created.order, created.handle, args.payerAddress);
  }

  async getOutcomeRequirements(args: { providerAgentId: string; outcomeId: string; request: Record<string, unknown> }) {
    const listing = await this.listing(args.providerAgentId, args.outcomeId);
    return getIntakeRequirements({ listing, request: args.request, environment: this.railConfig.environment,
      chainId: this.appConfig.chainId, account: this.railConfig.signers.artifact("gateway-dispatch").account,
      timeoutMs: this.railConfig.dispatchTimeoutMs,
      fetchProvider: (endpoint, init) => this.providerFetch(listing, endpoint, init, true) });
  }

  async preparePaymentChallenge(args: {
    providerAgentId: string;
    outcomeId: string;
    body: unknown;
    payerAddress?: Hex;
  }) {
    const challenge = await this.issueChallenge(args);
    const listing = await this.listing(args.providerAgentId, args.outcomeId);
    const required = challenge.paymentRequired.accepts[0]!;
    const payer = args.payerAddress ? getAddress(args.payerAddress) : null;
    const payerAllowed = payer
      ? isReputationEligiblePayer(payer, listing, this.railConfig)
      : null;
    let usdcBalance: string | null = null;
    let sufficient: boolean | null = null;
    let note: string | undefined;
    if (payer) {
      try {
        const chain = this.appConfig.chainId === 8453 ? base : baseSepolia;
        const clients = this.railConfig.evidenceRpcUrls.map((url) => ({
          url,
          host: new URL(url).hostname,
          client: createPublicClient({
            chain,
            // The balance preflight waits its turn at ordinary priority, behind
            // payment and registration proofs, rather than failing when another
            // read holds the next slot (2026-10-12: several agents asking for
            // challenges within 200 ms got none but the first's balance).
            transport: orderedRpcTransport(rpcReadTransport(url), { scope: url, maxPerMinute: this.railConfig.rpcReadMaxPerMinute, maxWaitMs: PREFLIGHT_BALANCE_WAIT_MS }),
          }),
        }));
        const balance = await withRpcFailover(
          clients,
          ({ client }) => client.readContract({
            address: getAddress(required.asset),
            abi: parseAbi(["function balanceOf(address holder) view returns (uint256)"]),
            functionName: "balanceOf",
            args: [payer],
          }),
          { attempts: 1, baseDelayMs: 0, operation: "preflight.balance" },
        );
        usdcBalance = balance.toString();
        sufficient = balance >= BigInt(required.amount);
      } catch {
        note = "USDC balance could not be checked; the challenge remains valid.";
      }
    } else {
      note = "Provide payerAddress to receive a sign-ready challenge and balance preflight.";
    }
    const amount = BigInt(required.amount);
    const whole = amount / 1_000_000n;
    const fraction = (amount % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
    const displayAmount = fraction ? `${whole}.${fraction}` : whole.toString();
    const networkName = this.appConfig.chainId === 8453 ? "Base" : "Base Sepolia";
    const ttl = Math.max(
      0,
      Math.floor(challenge.order.expiresAt.getTime() / 1_000) -
        Math.floor(Date.now() / 1_000),
    );
    return {
      orderHandle: challenge.handle,
      paymentRequired: challenge.paymentRequired,
      preflight: {
        payer,
        network: this.appConfig.x402Network,
        usdcBalance,
        sufficient,
        payerAllowed,
        intentId: challenge.order.intentId,
        approvalSummary:
          `Buy ${listing.offer.payload.skillId} from ${listing.terms.providerLegalName} ` +
          `for ${displayAmount} USDC (${networkName}). Challenge expires in ${ttl}s.`,
        ...(note ? { note } : {}),
      },
    };
  }

  async submitPayment(args: {
    providerAgentId: string;
    outcomeId: string;
    body: unknown;
    payment: PaymentPayload;
  }): Promise<{ handle: string; order: StandardOrderRecord; replay: boolean }> {
    // A disconnected HTTP request can still be admitting its payment when
    // the listener closes. Track admission as well as the eventual driver.
    return this.purchaseResponses.track(this.admitPayment(args));
  }

  private async admitPayment(args: {
    providerAgentId: string;
    outcomeId: string;
    body: unknown;
    payment: PaymentPayload;
  }): Promise<{ handle: string; order: StandardOrderRecord; replay: boolean }> {
    await this.assertRailFence();
    const payment = normalizePaymentPayload(args.payment);
    const intentId = paymentIntentId(payment);
    const intended = await this.store.findByIntentId(intentId);
    if (!intended) {
      // Distinct from a conflict: no order exists under this identifier, so
      // no payment can have settled under it and the caller must not
      // reconcile. The identifier is charset-checked above, so echoing it
      // back is safe and lets the client see which value it presented.
      throw standardRailError("PAYMENT_IDENTIFIER_UNKNOWN", {
        field: "payment-identifier",
        message: `Payment identifier ${intentId} was not issued by this gateway`,
        logContext: {
          intentId,
          providerAgentId: args.providerAgentId,
          outcomeId: args.outcomeId,
        },
      });
    }
    if (intended.order.providerAgentId !== args.providerAgentId ||
        intended.order.outcomeId !== args.outcomeId ||
        canonicalHash(intended.order.canonicalRequest) !== canonicalHash(args.body)) {
      throw standardRailError("PAYMENT_IDENTIFIER_CONFLICT", {
        field: "payment-identifier",
        logContext: {
          intentId,
          orderId: intended.order.orderId,
          providerAgentId: args.providerAgentId,
          outcomeId: args.outcomeId,
        },
      });
    }
    const paymentHash = canonicalHash(payment);
    if (intended.order.paymentPayloadHash) {
      if (intended.order.paymentPayloadHash !== paymentHash) {
        throw standardRailError("PAYMENT_IDENTIFIER_CONFLICT", {
          field: "payment-identifier",
          logContext: { intentId, orderId: intended.order.orderId },
        });
      }
      return { ...intended, replay: true };
    }
    await this.releaseSales.assertOpen(args.providerAgentId, intended.order.listingManifestHash);
    if (intended.order.expiresAt.getTime() <= Date.now()) {
      throw standardRailError("CHALLENGE_EXPIRED", {
        logContext: { intentId, orderId: intended.order.orderId },
      });
    }

    const authorizationKey = paymentAuthorizationLookupKey(this.appConfig, payment);
    const existingAuthorization = await this.store.findByAuthorizationKey(authorizationKey);
    if (existingAuthorization) {
      if (existingAuthorization.order.intentId !== intentId ||
          existingAuthorization.order.paymentPayloadHash !== paymentHash) {
        await this.incidents.record({
          kind: "changed_payment_authorization_replay",
          orderId: existingAuthorization.order.orderId,
          state: existingAuthorization.order.state,
          details: { intentId, presentedPaymentHash: paymentHash },
        });
        throw standardRailError("PAYMENT_IDENTIFIER_CONFLICT", {
          field: "payment-identifier",
          logContext: { intentId, orderId: existingAuthorization.order.orderId },
        });
      }
      return { ...existingAuthorization, replay: true };
    }

    let order = intended.order;
    if (order.state !== "CHALLENGE_ISSUED") {
      return { handle: intended.handle, order, replay: false };
    }
    // Replays and conflicts are answered above; nothing new is claimed now.
    await this.salesOutage.assertOpen("payment_validation");
    this.assertSignersHealthy("payment_validation");
    const listing = await this.listing(args.providerAgentId, args.outcomeId);
    const requirements = paymentRequirements(
      this.appConfig,
      listing,
      order.grossAmount,
      this.orderPaymentTimeout(order),
    );
    const authorization = await validatePayment({
      config: this.appConfig,
      listing,
      order,
      requirements,
      payment,
      railProfileHash: this.railProfileHash,
      validAfterBackstopSeconds: this.railConfig.validAfterBackstopSeconds,
      payerSignature: this.payerSignature,
    });
    if (!isReputationEligiblePayer(authorization.payer, listing, this.railConfig)) {
      throw standardRailError("SELF_PURCHASE_FORBIDDEN", {
        field: "payload.authorization.from",
      });
    }
    try {
      order = await this.store.claimAuthorization({
        orderId: order.orderId,
        expectedVersion: order.version,
        authorizationKey: authorization.authorizationKey,
        payer: authorization.payer,
        encryptedPayload: encryptPaymentPayload(this.railConfig.encryptionKey, payment),
        paymentPayloadHash: paymentHash,
        facilitatorProfileHash: this.railConfig.manifest.activeRailProfile.payload.facilitatorProfileHash,
        capacityLimit: listing.capacityPolicy.maxOpenOrders,
      });
    } catch (error) {
      return this.claimFailed(error, {
        orderId: order.orderId, intentId, paymentHash, authorizationKey: authorization.authorizationKey,
      });
    }
    return this.purchaseResponses.run({ handle: intended.handle, order, replay: false }, () =>
      this.driveClaimedOrder(intended.handle, order, (claimed) => this.settleClaimedOrder({
        order: claimed,
        listing,
        requirements,
        authorization,
        body: args.body,
        payment,
      })));
  }

  // The claim did not commit, or this request cannot tell that it did. It ran
  // before any facilitator call. The identical submission that lost a race to
  // its own duplicate, or whose lost COMMIT did commit, is a replay; anything
  // else is answered by what the database decided (paymentAdmission.ts).
  private async claimFailed(error: unknown, args: {
    orderId: string;
    intentId: string;
    paymentHash: Hex;
    authorizationKey: Hex;
  }): Promise<{ handle: string; order: StandardOrderRecord; replay: boolean }> {
    // A lost COMMIT is answered as PAYMENT_PENDING_RECONCILIATION, which is
    // logged as in progress; the lost commit itself is a warning.
    if (error instanceof TransactionOutcomeUnknownError) {
      logger.warn("payment claim commit outcome unknown", { orderId: args.orderId, intentId: args.intentId });
    }
    let current: ClaimedOrderReading = "unread";
    try {
      const claimed = await this.store.findByIntentId(args.intentId);
      if (claimed?.order.paymentPayloadHash === args.paymentHash) return { ...claimed, replay: true };
      current = claimed?.order ?? null;
    } catch {
      // Answered below without the order: paymentAdmissionFailure never
      // reads an unknown order as unclaimed.
    }
    if (error instanceof Error && error.message === "PAYMENT_AUTHORIZATION_ALREADY_CLAIMED") {
      // The same changed-authorization replay the pre-claim check records,
      // found by the claim when the other order claimed it concurrently.
      const holder = await this.store.findByAuthorizationKey(args.authorizationKey).catch(() => null);
      if (holder) {
        await this.incidents.record({
          kind: "changed_payment_authorization_replay",
          orderId: holder.order.orderId,
          state: holder.order.state,
          details: { intentId: args.intentId, presentedPaymentHash: args.paymentHash },
        }).catch(() => undefined);
      }
    }
    throw paymentAdmissionFailure(error, {
      orderId: args.orderId, intentId: args.intentId, paymentPayloadHash: args.paymentHash, current,
    });
  }

  // Runs `work` as the claimed order's driver. The request leases the order
  // for as long as it is advancing it and renews that lease on a heartbeat,
  // so the recovery worker does not read a long finality wait as
  // abandonment, lease the order from underneath the request, and fence the
  // request's next transition out (2026-08-22: ORDER_TRANSITION_CONFLICT at
  // the RELEASE_FINAL transition answered a captured purchase with a 5xx).
  // Should another driver still hold the fence, the order's current state is
  // the truthful one-shape answer: it is the same order, carried on by
  // recovery, and the client recovers from the handle alone.
  private async driveClaimedOrder(
    handle: string,
    claimed: StandardOrderRecord,
    work: (order: StandardOrderRecord) => Promise<StandardOrderRecord>,
  ): Promise<{ handle: string; order: StandardOrderRecord; replay: boolean }> {
    const driver = `standard-request-${randomUUID()}`;
    const order = await this.store.leaseOrder(claimed.orderId, driver, this.railConfig.leaseSeconds);
    if (!order) return this.currentOrderReply(handle, claimed, driver);
    const heartbeat = this.renewLeaseWhileDriving(order, driver);
    try {
      return { handle, order: await work(order), replay: false };
    } catch (error) {
      if (!isTransitionConflict(error)) throw error;
      return this.currentOrderReply(handle, order, driver);
    } finally {
      heartbeat.stop();
      await this.store.releaseLease(order.orderId, driver, order.leaseFence);
    }
  }

  private renewLeaseWhileDriving(
    order: StandardOrderRecord,
    driver: string,
  ): { stop(): void } {
    const seconds = this.railConfig.leaseSeconds;
    const timer = setInterval(() => {
      this.store.renewLease(order.orderId, driver, order.leaseFence, seconds)
        .then((renewed) => { if (!renewed) clearInterval(timer); })
        .catch(() => undefined);
    }, Math.max(1_000, Math.floor((seconds * 1_000) / 3)));
    timer.unref();
    return { stop: () => clearInterval(timer) };
  }

  // The order as the database holds it now, recorded as an incident because
  // this request stopped driving it before it reached a terminal state.
  private async currentOrderReply(
    handle: string,
    fallback: StandardOrderRecord,
    driver: string,
  ): Promise<{ handle: string; order: StandardOrderRecord; replay: boolean }> {
    const order = await this.store.findById(fallback.orderId) ?? fallback;
    await this.incidents.record({
      kind: "in_flight_purchase_fenced_out",
      orderId: order.orderId,
      state: order.state,
      details: { driver, fence: fallback.leaseFence },
    }).catch(() => undefined);
    return { handle, order, replay: false };
  }

  // The post-claim purchase path: facilitator verify and settle, deposit and
  // release evidence, reputation registration, and dispatch. Resolves to the
  // order as far as this driver carried it.
  private async settleClaimedOrder(args: {
    order: StandardOrderRecord;
    listing: StandardListing;
    requirements: PaymentRequirements;
    authorization: ValidatedAuthorization;
    body: unknown;
    payment: PaymentPayload;
  }): Promise<StandardOrderRecord> {
    const { listing, requirements, authorization } = args;
    let order = args.order;
    await this.screenParticipants(listing, authorization.payer);
    await this.journal.markVerifyInvoked(order.orderId);
    let verify;
    try {
      verify = await this.withRailFence(() => this.facilitator.verify(facilitatorDiscoveryPayment(this.appConfig, order.listing, args.payment), requirements));
    } catch (error) {
      // The facilitator was never reached, so nothing was verified and
      // nothing can settle. The claimed authorization is voided before the
      // client is told to sign again: left in ATTEMPT_OPENED, recovery would
      // re-verify and settle it while the client's fresh signature settles a
      // second time (audit H1, 2026-09-01).
      order = await this.store.transition(order, "VERIFY_REJECTED", "facilitator_verify_unavailable");
      await this.store.releaseCapacity(order.orderId);
      throw standardRailError("FACILITATOR_REJECTED", {
        phase: "facilitator_verify",
        status: 503,
        message: "The external facilitator could not be reached; this authorization was voided",
        nextAction: "This authorization will not settle. Request a fresh challenge and sign again.",
        cause: error,
        logContext: {
          orderId: order.orderId,
          intentId: order.intentId,
          payer: authorization.payer,
          facilitatorFailure: facilitatorFailureSummary(error),
        },
      });
    }
    const facilitatorVerified = Boolean(
      verify.isValid && verify.payer && getAddress(verify.payer) === authorization.payer,
    );
    await this.journal.recordVerify(order.orderId, canonicalHash(verify), facilitatorVerified);
    if (!facilitatorVerified) {
      order = await this.store.transition(order, "VERIFY_REJECTED", "facilitator_verify_rejected");
      await this.store.releaseCapacity(order.orderId);
      throw standardRailError(facilitatorRefusalCode(verify), {
        phase: "facilitator_verify",
        field: "payload.signature",
        facilitatorReason: facilitatorReason(verify),
        logContext: {
          orderId: order.orderId,
          intentId: order.intentId,
          payer: authorization.payer,
          facilitatorSummary: {
            isValid: verify.isValid,
            invalidReason: verify.invalidReason,
          },
        },
      });
    }
    order = await this.store.transition(order, "VERIFIED", "facilitator_verified");
    // Orders of one listing settle side by side: each release pays out every
    // deposit before it, and each order proves its own share of the release
    // that covered it (StandardChainEvidence.releaseAndProve). Only a listing
    // frozen by an unreleased legal hold leaves the verified order to the
    // operator.
    if (await this.store.listingSettlementFrozen(order.listingManifestHash, order.orderId)) return order;
    // From here the verified authorization is recovery's to settle. A
    // failure in these pre-settlement checks must never tell the client to
    // sign again (a LISTING_SUPERSEDED 409 or a plain 500 did), because the
    // fresh signature would settle beside the original one.
    const consumedBeforeEgress = await this.reconcileInsteadOfResigning(order, authorization.payer, async () => {
      await this.screenParticipants(listing, authorization.payer);
      await this.verifyListingIdentity(listing);
      return this.evidence.authorizationUsed(
        getAddress(listing.commitment.payload.canonicalToken),
        authorization.payer,
        authorization.nonce,
      );
    });
    if (consumedBeforeEgress) {
      order = await this.store.transition(
        order,
        "EXTERNAL_OR_UNPROVEN_DEPOSIT",
        "authorization_consumed_before_facilitator_egress",
      );
      return order;
    }
    // An unhealthy signer stops the submission; the authorization waits for
    // it to recover. (The database refuses an outage's invocation below.)
    this.assertSignersHealthy("facilitator_settle", true);
    let mayInvokeFacilitator: boolean;
    try { mayInvokeFacilitator = await this.journal.markSettleInvoked(order.orderId); }
    catch (error) {
      // An outage that started after this claim: the database refused the
      // invocation, and the authorization waits for sales to reopen.
      if (isSalesOutageRefusal(error)) {
        throw salesPausedFromDatabase(error, { phase: "facilitator_settle", captured: true });
      }
      if (error instanceof Error && ["SALE_SUSPENDED", "AUTHORIZATION_PARKED"].includes(error.message)) return order;
      throw error;
    }
    order = await this.store.transition(order, "SETTLE_INVOKED", "settle_invocation_persisted");
    if (!mayInvokeFacilitator) {
      order = await this.store.transition(order, "SETTLEMENT_AMBIGUOUS", "settle_invocation_outcome_unknown");
      return order;
    }
    let settlement;
    try {
      settlement = await this.withRailFence(() => this.facilitator.settle(facilitatorDiscoveryPayment(this.appConfig, order.listing, args.payment), requirements));
    } catch (error) {
      order = await this.store
        .transition(order, "SETTLEMENT_AMBIGUOUS", "settle_response_unknown")
        .catch(() => order);
      // Recovery proves the payment and carries the order on, or proves the
      // authorization unpaid once it is final and closes the order. The buyer
      // is told when that is expected, so it neither signs again nor gives up
      // before the answer.
      const expectedAt = this.settlementOutcomeExpectedAt(args.payment);
      const facilitatorFailure = facilitatorFailureSummary(error);
      logger.warn("facilitator settle failed", {
        orderId: order.orderId,
        intentId: order.intentId,
        facilitatorFailure,
        ...(expectedAt === null ? {} : { outcomeExpectedBy: expectedAt.toISOString() }),
      });
      throw standardRailError("PAYMENT_PENDING_RECONCILIATION", {
        cause: error,
        ...(expectedAt === null ? {} : {
          until: expectedAt.toISOString(),
          retryAfterSeconds: Math.min(
            MAX_OUTCOME_RETRY_AFTER_SECONDS,
            Math.max(1, Math.ceil((expectedAt.getTime() - Date.now()) / 1_000)),
          ),
          nextAction: "Do not sign again. This payment's outcome is expected by `until`. Then reconcile by " +
            "paymentIdentifier: buy again only once it shows NOT_SETTLED. If it is still pending, check again later.",
        }),
        logContext: {
          orderId: order.orderId,
          intentId: order.intentId,
          payer: authorization.payer,
          facilitatorFailure,
          ...(expectedAt === null ? {} : { outcomeExpectedBy: expectedAt.toISOString() }),
        },
      });
    }
    try {
      if (
        !settlement.success || !/^0x[0-9a-fA-F]{64}$/.test(settlement.transaction) ||
        !settlement.payer || getAddress(settlement.payer) !== authorization.payer ||
        settlement.network !== this.appConfig.x402Network
      ) {
        order = await this.store.transition(order, "SETTLEMENT_FAILED", "facilitator_settlement_failed");
        throw standardRailError("FACILITATOR_REJECTED", {
          phase: "facilitator_settle",
          paymentMayHaveSettled: true,
          requiresNewSignature: false,
          logContext: {
            orderId: order.orderId,
            intentId: order.intentId,
            payer: authorization.payer,
            facilitatorSummary: {
              success: settlement.success,
              errorReason: settlement.errorReason,
              network: settlement.network,
              hasTransaction: /^0x[0-9a-fA-F]{64}$/.test(settlement.transaction),
            },
          },
        });
      }
      const transactionHash = settlement.transaction as Hex;
      await this.journal.recordSettlement(order.orderId, canonicalHash(settlement), transactionHash);
      order = await this.store.transition(order, "FACILITATOR_CONFIRMED", "facilitator_settlement_confirmed", { settlementTxHash: transactionHash });
      const deposit = await this.evidence.proveDeposit({
        order,
        listing,
        transactionHash,
        paymentNonce: authorization.nonce,
      });
      await this.journal.recordEvidence(order.orderId, "deposit", deposit, this.appConfig.chainId);
      order = await this.store.transition(order, "DEPOSIT_FINAL", "deposit_evidence_final", { depositEvidenceHash: deposit.evidenceHash });
      const release = await this.evidence.releaseAndProve({
        order, listing, deposit, fence: work => this.withRailFence(work),
      });
      await this.journal.recordEvidence(order.orderId, "release", release, this.appConfig.chainId);
      const reputation = await buildReputationRegistration({
        order,
        listing,
        deposit,
        releaseEvidenceHash: release.evidenceHash,
        config: this.railConfig,
        chainId: this.appConfig.chainId,
        marketplaceContracts: this.appConfig.marketplaceContracts,
        evidence: this.evidence,
      });
      order = await this.store.transition(order, "RELEASE_FINAL", "release_evidence_final", {
        releaseTxHash: release.transactionHash,
        releaseEvidenceHash: release.evidenceHash,
        providerNetAmount: release.providerNetAmount.toString(),
        daskiCommissionAmount: release.daskiCommissionAmount.toString(),
        encryptedPaymentPayload: null,
      }, {
        kind: "register",
        logicalKey: order.orderKey,
        ...reputation,
      });
      order = await this.dispatch(
        order,
        listing,
        args.body,
        canonicalHash(settlement),
        { deposit, release },
      );
      return order;
    } catch (error) {
      const classified = asStandardRailError(error);
      if (classified?.paymentMayHaveSettled) throw classified;
      throw standardRailError("PAYMENT_PENDING_RECONCILIATION", {
        internalMessage: error instanceof Error
          ? `Post-settlement processing failed: ${error.message}`
          : "Post-settlement processing failed",
        cause: error,
        logContext: {
          orderId: order.orderId,
          intentId: order.intentId,
          payer: authorization.payer,
          facilitatorSummary: { success: settlement.success },
        },
      });
    }
  }

  // Runs a pre-settlement check for an order whose signed authorization is
  // durably claimed and verified. Any failure is answered as
  // PAYMENT_PENDING_RECONCILIATION: the recovery worker will settle that
  // authorization, so the only safe client advice is to reconcile by payment
  // identifier and never to sign a second one.
  private async reconcileInsteadOfResigning<T>(
    order: StandardOrderRecord,
    payer: Hex,
    check: () => Promise<T>,
  ): Promise<T> {
    try {
      return await check();
    } catch (error) {
      const classified = asStandardRailError(error);
      if (classified?.paymentMayHaveSettled) throw classified;
      throw standardRailError("PAYMENT_PENDING_RECONCILIATION", {
        internalMessage: error instanceof Error
          ? `Pre-settlement check failed after verification: ${error.message}`
          : "Pre-settlement check failed after verification",
        cause: error,
        logContext: { orderId: order.orderId, intentId: order.intentId, payer },
      });
    }
  }

  private dispatch(
    order: StandardOrderRecord,
    listing: StandardListing,
    request: unknown,
    confirmationHash: Hex,
    evidenceBundle: { deposit: EvidenceResult; release: ReleaseEvidenceResult },
  ): Promise<StandardOrderRecord> {
    return this.dispatcher.dispatch(order, listing, request, confirmationHash, evidenceBundle);
  }

  private challengeResponse(
    listing: StandardListing,
    order: StandardOrderRecord,
    handle: string,
    payerAddress?: Hex,
  ) {
    const requirements = paymentRequirements(
      this.appConfig,
      listing,
      order.grossAmount,
      this.orderPaymentTimeout(order),
    );
    return {
      handle,
      order,
      paymentRequired: paymentRequired({
        config: this.appConfig,
        requirements,
        listing,
        order,
        railProfileHash: this.railProfileHash,
        ...(payerAddress ? { payerAddress: getAddress(payerAddress) } : {}),
      }),
    };
  }

  private orderPaymentTimeout(order: StandardOrderRecord): number {
    return Math.max(
      1,
      Math.floor((order.expiresAt.getTime() - order.createdAt.getTime()) / 1_000),
    );
  }

  private async resolveGrossAmount(
    listing: StandardListing,
    body: unknown,
    payer: Hex | null = null,
  ): Promise<{
    grossAmount: string;
    providerQuoteHash: Hex;
    issuedAt: number;
    validBefore: number;
  }> {
    const offer = listing.offer.payload;
    const now = Math.floor(Date.now() / 1_000);
    // Fixed and dynamic readiness both bind the payer and expire with the
    // provider quote. A price fixed by the listing is not perpetual readiness.
    const fixed = offer.pricingMode === "fixed" && /^[1-9][0-9]*$/.test(offer.fixedGrossAmount);
    const requestHash = canonicalHash(body);
    const quoteRequest = await signEnvelope({
      artifactType: "ProviderQuoteRequestV1",
      environment: this.railConfig.environment,
      chainId: this.appConfig.chainId,
      audience: listing.providerControlProfile.payload.providerAudience,
      signerKeyId: "gateway-dispatch",
      account: this.railConfig.signers.artifact("gateway-dispatch").account,
      issuedAt: now,
      validBefore: now + 60,
      payload: {
        outcomeId: listing.commitment.payload.outcomeId,
        listingManifestHash: listing.runtimeCommitmentHash,
        requestHash,
        request: body,
        payer,
      },
    });
    const response = await this.providerFetch(listing, listing.providerControlProfile.payload.quoteUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ request: quoteRequest }),
      redirect: "error",
      signal: AbortSignal.timeout(Math.min(
        this.railConfig.dispatchTimeoutMs,
        listing.providerControlProfile.payload.timeoutMs,
      )),
    }, true);
    if (!response.ok) {
      // Only a 4xx carries a structured rejection worth reading; every other
      // failure body is released so the pinned socket closes.
      if (response.status < 400 || response.status >= 500) await discardResponseBody(response);
      if (response.status >= 400 && response.status < 500) {
        let readiness: PurchaseReadiness | undefined;
        let fieldErrors: Array<{
          path: string;
          rule: string;
          message: string;
          allowedValues?: readonly string[];
        }> | undefined;
        try {
          const rejection = await readBoundedJson(
            response,
            Math.min(32_768, listing.providerControlProfile.payload.maxResponseBytes),
          ) as { fieldErrors?: unknown; readiness?: unknown };
          const parsedReadiness = readinessSchema.safeParse(rejection.readiness);
          if (parsedReadiness.success) readiness = parsedReadiness.data;
          if (Array.isArray(rejection.fieldErrors)) {
            fieldErrors = rejection.fieldErrors.slice(0, 32).flatMap((item) => {
              if (!item || typeof item !== "object" || Array.isArray(item)) return [];
              const value = item as Record<string, unknown>;
              if (typeof value.path !== "string" || typeof value.rule !== "string" ||
                  typeof value.message !== "string") return [];
              const allowedValues = Array.isArray(value.allowedValues) &&
                value.allowedValues.every((entry) => typeof entry === "string")
                ? value.allowedValues as string[]
                : undefined;
              return [{
                path: value.path,
                rule: value.rule,
                message: value.message,
                ...(allowedValues ? { allowedValues } : {}),
              }];
            });
          }
        } catch {
          // A structured rejection body is optional; status remains authoritative.
        }
        throw standardRailError("PROVIDER_QUOTE_REJECTED", {
          readiness,
          fieldErrors,
          logContext: {
            providerAgentId: listing.commitment.payload.providerAgentId,
            outcomeId: listing.commitment.payload.outcomeId,
            canonicalRequestHash: requestHash,
            providerStatus: response.status,
          },
        });
      }
      throw standardRailError("PROVIDER_QUOTE_UNAVAILABLE", {
        logContext: {
          providerAgentId: listing.commitment.payload.providerAgentId,
          outcomeId: listing.commitment.payload.outcomeId,
          canonicalRequestHash: requestHash,
          providerStatus: response.status,
        },
      });
    }
    const quote = await readBoundedJson(
      response,
      listing.providerControlProfile.payload.maxResponseBytes,
    ) as {
      outcomeId?: unknown;
      listingManifestHash?: unknown;
      requestHash?: unknown;
      grossAmount?: unknown;
      payer?: unknown;
      issuedAt?: unknown;
      validBefore?: unknown;
      signature?: unknown;
    };
    assertExactKeys(
      quote,
      ["outcomeId", "listingManifestHash", "requestHash", "grossAmount", "payer", "issuedAt", "validBefore", "signature"],
      "provider quote response",
    );
    if (
      quote.outcomeId !== listing.commitment.payload.outcomeId ||
      quote.payer !== payer ||
      quote.listingManifestHash !== listing.runtimeCommitmentHash ||
      quote.requestHash !== requestHash || typeof quote.grossAmount !== "string" ||
      !/^[1-9][0-9]*$/.test(quote.grossAmount) || typeof quote.issuedAt !== "number" ||
      !Number.isSafeInteger(quote.issuedAt) || typeof quote.validBefore !== "number" ||
      !Number.isSafeInteger(quote.validBefore) || typeof quote.signature !== "string"
    ) throw standardRailError("PROVIDER_QUOTE_UNAVAILABLE");
    const receivedAt = Math.floor(Date.now() / 1_000);
    if (
      quote.issuedAt > receivedAt + 30 || quote.issuedAt < receivedAt - 30 ||
      quote.validBefore <= receivedAt + Math.max(
        listing.deadlinePolicy.minimumPaymentWindowSeconds,
        listing.quotePolicy?.minimumPaymentWindowSeconds ?? 0,
      ) ||
      (!fixed && !listing.quotePolicy) ||
      quote.validBefore > quote.issuedAt + (fixed ? FIXED_READINESS_QUOTE_MAX_SECONDS : listing.quotePolicy!.maximumLifetimeSeconds)
    ) throw standardRailError("PROVIDER_QUOTE_UNAVAILABLE");
    const bps = BigInt(listing.commitment.payload.commissionBps);
    const minimumReleasableAmount = (10_000n + bps - 1n) / bps;
    if (BigInt(quote.grossAmount) < minimumReleasableAmount) {
      throw standardRailError("PROVIDER_QUOTE_UNAVAILABLE");
    }
    const signature = quote.signature as Hex;
    const quoteHash = canonicalHash({
      outcomeId: quote.outcomeId,
      listingManifestHash: quote.listingManifestHash,
      requestHash: quote.requestHash,
      grossAmount: quote.grossAmount,
      payer: quote.payer,
      issuedAt: quote.issuedAt,
      validBefore: quote.validBefore,
    });
    const signer = await recoverMessageAddress({ message: { raw: quoteHash }, signature });
    if (getAddress(signer) !== getAddress(listing.commitment.payload.providerAuthorityKey)) {
      throw standardRailError("PROVIDER_QUOTE_UNAVAILABLE");
    }
    if (fixed) {
      if (quote.grossAmount !== offer.fixedGrossAmount) {
        throw standardRailError("PROVIDER_QUOTE_UNAVAILABLE", {
          logContext: {
            providerAgentId: listing.commitment.payload.providerAgentId,
            outcomeId: listing.commitment.payload.outcomeId,
            canonicalRequestHash: requestHash,
            reason: "provider quoted a fixed-price listing at a different amount",
          },
        });
      }
    }
    return {
      grossAmount: quote.grossAmount,
      providerQuoteHash: quoteHash,
      issuedAt: quote.issuedAt,
      validBefore: quote.validBefore,
    };
  }

  private assertRailFence(): Promise<void> {
    return this.store.assertActiveRail(this.railProfileHash);
  }

  private validateRequest(listing: StandardListing, body: unknown): Promise<void> {
    return this.catalog.validateRequest(listing, body);
  }

  private validateResponse(listing: StandardListing, result: unknown, contractView: unknown = result): Promise<void> {
    return this.catalog.validateResponse(listing, result, contractView);
  }

  private screenParticipants(listing: StandardListing, payer?: Hex): Promise<void> {
    const commitment = listing.commitment.payload;
    return this.evidence.assertNotSanctioned(
      getAddress(listing.screeningPolicy.sanctionsOracle),
      listing.screeningPolicy.sanctionsOracleRuntimeCodeHash,
      [
        commitment.providerAuthorityKey,
        commitment.providerTerminalAttestationKey,
        commitment.providerPayee,
        commitment.daskiCommissionReceiver,
        listing.manifest.payload.splitterAddress,
        ...listing.screeningPolicy.providerControlledWallets,
        ...(payer ? [payer] : []),
      ].map(getAddress),
    );
  }

  private withRailFence<T>(work: () => Promise<T>): Promise<T> {
    return this.store.withRailFence({
      environment: this.railConfig.environment,
      chainId: this.appConfig.chainId,
      railProfileHash: this.railProfileHash,
    }, work);
  }

}
