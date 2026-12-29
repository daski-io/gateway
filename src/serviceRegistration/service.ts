import { randomUUID } from "node:crypto";
import { getAddress, type Address, type Hex } from "viem";
import type { Config } from "../config.js";
import {
  withRecovered,
  type MarketplaceChainReader,
  type MarketplaceServiceRecord,
  type MarketplaceServiceRow,
} from "../marketplace/reader.js";
import { canonicalHash } from "../standardRail/canonical.js";
import type { StandardRailConfig } from "../standardRail/config.js";
import type {
  AssetActionDefinitionV1,
  ProviderServicingAdmissionV1,
  SignedEnvelope,
} from "../standardRail/types.js";
import { SignerRefused, SignerUnavailable } from "../standardRail/signer.js";
import { logger } from "../util/logger.js";
import {
  registrationAuthReason,
  type RegistrationAuthReason,
  verifyRegistrationEvidence,
  verifyRegistrationIntent,
} from "./auth.js";
import { parseProviderServiceCard } from "./card.js";
import { SCHEMA_BUDGET_QUARANTINE_CODE } from "./store.js";
import { fetchProviderCardJson } from "./cardFetch.js";
import {
  NO_PROVIDER_PRESENTATION,
  ProviderPresentations,
  type ProviderPresentation,
} from "./providerPresentation.js";
import type { RegistrationEvidenceVerifier } from "./evidence.js";
import {
  computeServiceId,
  dynamicRegistrationPolicy,
  prepareServiceRegistration,
  validateServiceRegistrationContract,
} from "./preparation.js";
import {
  buildRuntimeListingCommitment,
  runtimeCommitmentHash,
} from "./runtimeCommitment.js";
import {
  ServiceRegistrationStore,
  type StoredRegistration,
} from "./store.js";
import type {
  ProviderServiceCard,
  ProviderServiceRegistrationEvidenceEnvelope,
} from "./types.js";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export class RegistrationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly reason?: RegistrationAuthReason,
  ) {
    super(message);
  }
}

class PreparedRegistrationDrift extends Error {}

interface ProviderAuthority {
  owner: Address;
  agentWallet: Address;
}

function providerAuthority(raw: unknown, expectedAgentId: string): ProviderAuthority {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("provider record is invalid");
  }
  const provider = raw as {
    agentId?: unknown;
    active?: unknown;
    identity?: { owner?: unknown; agentWallet?: unknown };
  };
  if (
    provider.agentId !== expectedAgentId ||
    provider.active !== true ||
    typeof provider.identity?.owner !== "string" ||
    typeof provider.identity.agentWallet !== "string"
  ) throw new Error("provider is not active");
  return {
    owner: getAddress(provider.identity.owner),
    agentWallet: getAddress(provider.identity.agentWallet),
  };
}

function assertServiceMatches(
  service: MarketplaceServiceRow,
  expected: {
    providerAgentId: string;
    serviceId: Hex;
    serviceSlug: string;
    serviceVersion: string;
  },
): void {
  const canonicalId = computeServiceId(
    expected.providerAgentId,
    expected.serviceSlug,
    expected.serviceVersion,
  );
  if (
    canonicalId !== expected.serviceId ||
    !service.active ||
    service.providerAgentId !== expected.providerAgentId ||
    service.serviceId.toLowerCase() !== expected.serviceId.toLowerCase() ||
    service.serviceSlug !== expected.serviceSlug ||
    service.version !== expected.serviceVersion
  ) throw new RegistrationError(
    409,
    "SERVICE_CHAIN_BINDING_MISMATCH",
    "The finalized service record does not match the signed registration.",
  );
  let uri: URL;
  try { uri = new URL(service.serviceUri); } catch {
    throw new RegistrationError(409, "SERVICE_URI_INVALID", "The finalized service URI is invalid.");
  }
  if (
    uri.protocol !== "https:" || uri.username || uri.password || uri.hash ||
    uri.toString().length > 2_048
  ) throw new RegistrationError(
    409,
    "SERVICE_URI_INVALID",
    "The finalized service URI must be credential-free HTTPS.",
  );
  try { getAddress(service.serviceWallet); } catch {
    throw new RegistrationError(409, "SERVICE_WALLET_INVALID", "The finalized service wallet is invalid.");
  }
}

function sameTransactions(
  left: ProviderServiceRegistrationEvidenceEnvelope,
  right: ProviderServiceRegistrationEvidenceEnvelope,
): boolean {
  const normalize = (value: ProviderServiceRegistrationEvidenceEnvelope) =>
    [...value.payload.splitterTransactionHashes]
      .sort((a, b) => a.listingId.localeCompare(b.listingId))
      .map(({ listingId, transactionHash }) => ({
        listingId,
        transactionHash: transactionHash.toLowerCase(),
      }));
  return canonicalHash(normalize(left)) === canonicalHash(normalize(right));
}

// Per-skill availability is mutable card state that follows every refresh;
// it is not part of listing identity.
function listingAvailability(
  record: StoredRegistration,
  card: ProviderServiceCard,
): Array<{ listingId: string; acceptingNewOrders: boolean }> {
  const skills = new Map(
    card.skills.map((skill) => [skill.skillId, skill.acceptingNewOrders]),
  );
  return record.prepared.listings.map((listing) => ({
    listingId: listing.listingId,
    acceptingNewOrders: skills.get(listing.skillId) ?? false,
  }));
}

function registrationView(record: StoredRegistration) {
  return {
    registrationId: record.registrationId,
    state: record.state,
    providerAgentId: record.providerAgentId,
    serviceId: record.serviceId,
    serviceSlug: record.serviceSlug,
    serviceVersion: record.serviceVersion,
    agentCardUrl: record.agentCardUrl,
    providerPayee: record.providerPayee,
    marketplaceEnabled: record.marketplaceEnabled,
    registrationHealthy: record.registrationHealthy,
    nextAction: ["PREPARED", "EVIDENCE_PENDING"].includes(record.state)
      ? "submit-splitter-evidence"
      : null,
    prepared: record.prepared,
    activatedAt: record.activatedAt?.toISOString() ?? null,
    updatedAt: record.updatedAt.toISOString(),
  };
}

// The manifest's envelopes never change at runtime: hash each once.
const envelopeHashes = new WeakMap<object, Hex>();
function envelopeHash(envelope: object): Hex {
  let found = envelopeHashes.get(envelope);
  if (!found) {
    found = canonicalHash(envelope);
    envelopeHashes.set(envelope, found);
  }
  return found;
}

// What a service's owners can do with an asset they bought, beyond its
// registered listings: the active signed catalog's actions for this service,
// presented with the card's copy. Free and wallet-authorized; never a listing.
function ownerActionsView(
  record: StoredRegistration,
  actions: readonly AssetActionDefinitionV1[],
) {
  const registered = new Set(record.card.skills.map((skill) => skill.skillId));
  const presentations = new Map(
    (record.card.supplementarySkills ?? []).map((item) => [item.skillId, item]),
  );
  return actions
    .filter((action) =>
      action.serviceId.toLowerCase() === record.serviceId.toLowerCase() &&
      !registered.has(action.actionId))
    .map((action) => {
      const presentation = presentations.get(action.actionId);
      return {
        actionId: action.actionId,
        name: presentation?.name ?? action.actionId,
        description: presentation?.description ?? null,
        documentationUrl: presentation?.documentationUrl ?? null,
        assetType: action.assetType,
        destructive: action.destructive,
        paymentRequired: false,
      };
    });
}

// Free skills the provider serves on its own A2A endpoint, outside gateway
// commerce: the card's open free skills that are neither listings nor owner
// actions. `fileInputs` appears only on a skill whose card declares it.
function freeSkillsView(
  record: StoredRegistration,
  ownerActionIds: ReadonlySet<string>,
) {
  const registered = new Set(record.card.skills.map((skill) => skill.skillId));
  return (record.card.supplementarySkills ?? [])
    .filter((item) =>
      item.access === "open-free-a2a" && item.paymentRequired === false &&
      !registered.has(item.skillId) && !ownerActionIds.has(item.skillId))
    .map((item) => ({
      skillId: item.skillId,
      name: item.name,
      description: item.description,
      documentationUrl: item.documentationUrl,
      ...(item.fileInputs ? { fileInputs: item.fileInputs } : {}),
    }));
}

export function publicServiceView(
  record: StoredRegistration,
  runtimeCommitments: ReadonlyMap<string, {
    runtimeCommitmentHash: `0x${string}`;
    runtimeCommitment: unknown;
  }> = new Map(),
  assetActions: readonly AssetActionDefinitionV1[] = [],
  // The provider's website and logo from its ERC-8004 registration file (providerPresentation.ts).
  provider: ProviderPresentation = NO_PROVIDER_PRESENTATION,
) {
  const listings = new Map(record.prepared.listings.map((item) => [item.skillId, item]));
  const ownerActions = ownerActionsView(record, assetActions);
  const freeSkills = freeSkillsView(
    record,
    new Set(ownerActions.map((action) => action.actionId)),
  );
  return {
    gatewayRegistrationId: record.registrationId,
    providerAgentId: record.providerAgentId,
    providerWebsiteUrl: provider.websiteUrl,
    providerLogoUrl: provider.logoUrl,
    serviceId: record.serviceId,
    agentCardUrl: record.agentCardUrl,
    providerPayee: record.providerPayee,
    legal: record.card.legal,
    name: record.card.name,
    description: record.card.description,
    service: record.card.service,
    // Display information, present only when the card gives some.
    ...(record.card.listing ? { listing: record.card.listing } : {}),
    standardRail: record.card.standardRail,
    skills: record.card.skills.map((skill) => {
      const listing = listings.get(skill.skillId)!;
      const commitment = runtimeCommitments.get(listing.listingId) ?? null;
      return {
        ...skill,
        // Whether a buyer can start with this skill: a paid one that needs no
        // asset bought before. A renewal or a change of an owned asset does not.
        startsPurchase: skill.contract.paymentRequired && !skill.contract.requiresAssetOwnership,
        listing: {
          listingId: listing.listingId,
          listingKey: listing.listingKey,
          paymentRequired: listing.paymentRequired,
          splitterAddress: listing.splitterAddress,
          runtimeCommitmentHash: commitment?.runtimeCommitmentHash ?? null,
          // The preimage is public so any party can re-derive the hash and
          // fetch the referenced signed artifacts by content hash.
          runtimeCommitment: commitment?.runtimeCommitment ?? null,
        },
      };
    }),
    ownerActions,
    freeSkills,
    freshness: {
      lastValidatedAt: record.lastRefreshedAt?.toISOString() ?? null,
      presentationStaleAfterSeconds: 86_400,
      commerceFreshnessSeconds: 300,
    },
  };
}

export class ServiceRegistrationService {
  private refreshTimer: NodeJS.Timeout | null = null;
  private refreshWork: Promise<void> | null = null;
  private activeRegistrationWork = 0;
  private readonly evidenceWork = new Map<string, Promise<void>>();
  private activationListener: ((record: StoredRegistration) => void) | null = null;
  private readonly providerPresentations: ProviderPresentations;

  constructor(
    private readonly config: Config,
    private readonly railConfig: StandardRailConfig,
    private readonly store: ServiceRegistrationStore,
    private readonly marketplace: MarketplaceChainReader,
    private readonly evidenceVerifier: RegistrationEvidenceVerifier,
    private readonly cardLoader: (url: string) => Promise<unknown> =
      (url) => fetchProviderCardJson(url),
    // The reader public views present reputation through. Authority,
    // activation and refresh keep the live `marketplace`.
    private readonly publicMarketplace: MarketplaceChainReader = marketplace,
  ) {
    this.providerPresentations = new ProviderPresentations(publicMarketplace, cardLoader);
  }

  policy() {
    const policy = dynamicRegistrationPolicy(this.config, this.railConfig);
    return {
      schemaVersion: 1,
      environment: this.railConfig.environment,
      chainId: this.config.chainId,
      audience: this.config.publicUrl,
      providerSignerKeyId: "provider-authority",
      serviceRegistry: this.config.marketplaceContracts.serviceRegistry,
      defaultMarketplaceEnabled: this.config.chainId === 84532,
      railPolicyHash: policy.policyVersionHash,
      canonicalToken: policy.canonicalToken,
      daskiCommissionReceiver: policy.daskiCommissionReceiver,
      commissionBps: policy.commissionBps,
      splitterFactory: policy.splitterFactory,
      splitterCreationCodeHash: policy.splitterCreationCodeHash,
      splitterFactoryRuntimeCodeHash: policy.splitterFactoryRuntimeCodeHash,
      intentMaximumLifetimeSeconds: 600,
    };
  }

  private async boundedRegistrationWork<T>(work: () => Promise<T>): Promise<T> {
    if (this.activeRegistrationWork >= 4) {
      throw new RegistrationError(
        429,
        "REGISTRATION_CAPACITY_REACHED",
        "Registration validation capacity is temporarily exhausted.",
      );
    }
    this.activeRegistrationWork += 1;
    try {
      return await work();
    } finally {
      this.activeRegistrationWork -= 1;
    }
  }

  async acknowledgeRevisionFence(raw: unknown, options: { operator?: boolean } = {}) {
    const candidate = raw as { payload?: { providerAgentId?: unknown; serviceId?: unknown } };
    const providerAgentId = candidate?.payload?.providerAgentId;
    const serviceId = candidate?.payload?.serviceId;
    if (typeof providerAgentId === "string" && typeof serviceId === "string" &&
        /^(0|[1-9][0-9]{0,77})$/.test(providerAgentId) && /^0x[0-9a-f]{64}$/.test(serviceId)) {
      const prior = await this.store.acknowledgedRevisionFence(canonicalHash(raw));
      if (prior) return prior;
    }
    const { envelope } = await verifyRegistrationIntent({
      raw, config: this.config, railConfig: this.railConfig, marketplace: this.marketplace,
      afterAuthority: async () => {
        // Only the finalized provider authority charges this bucket. The exact
        // authenticated coordinator path has independent admission, while the
        // transport continues enforcing the endpoint's actual read budget.
        if (options.operator) return;
        const maximum = Math.max(1, Math.min(this.config.stateChangeGlobalMaxPerMinute,
          Math.floor(this.config.rpcReadMaxPerMinute / 27)));
        if (await this.store.consumeFenceBudget() > maximum)
          throw new RegistrationError(429, "RATE_LIMITED", "Registration fence capacity is temporarily exhausted.");
      },
    });
    const payload = envelope.payload;
    const service = await this.marketplace.getService(payload.serviceId);
    try { assertServiceMatches(service, payload); }
    catch { throw new RegistrationError(401, "REGISTRATION_AUTH_INVALID", "The signed fence does not match the finalized service."); }
    return this.store.acknowledgeRevisionFence(envelope);
  }

  revisionFence(providerAgentId: string, serviceId: Hex) {
    return this.store.revisionFence(providerAgentId, serviceId);
  }

  async register(raw: unknown, idempotencyKey: string) {
    return this.boundedRegistrationWork(async () => {
      let rawHash: Hex | null = null;
      let untrustedProviderAgentId: string | null = null;
      try {
        rawHash = canonicalHash(raw);
        const candidate = raw as {
          payload?: { providerAgentId?: unknown };
        };
        const value = candidate?.payload?.providerAgentId;
        if (
          typeof value === "string" &&
          /^(?:0|[1-9]\d{0,77})$/.test(value)
        ) {
          untrustedProviderAgentId = value;
        }
      } catch {
        rawHash = null;
      }
      if (rawHash && untrustedProviderAgentId) {
        const replay = await this.store.getByIdempotency(
          untrustedProviderAgentId,
          idempotencyKey,
        );
        if (replay) {
          if (replay.requestHash !== rawHash) {
            throw new RegistrationError(
              409,
              "IDEMPOTENCY_KEY_REUSED",
              "The idempotency key was already used for a different request.",
            );
          }
          return { created: false, registration: registrationView(replay) };
        }
      }

      let verified;
      try {
        verified = await verifyRegistrationIntent({
          raw,
          config: this.config,
          railConfig: this.railConfig,
          marketplace: this.marketplace,
        });
      } catch {
        throw new RegistrationError(
          401,
          "REGISTRATION_AUTH_INVALID",
          "The signed registration intent or finalized provider authority is invalid.",
        );
      }
      const { envelope, owner, agentWallet, signer } = verified;
      const requestHash = canonicalHash(envelope);
      const prior = await this.store.getByIdempotency(
        envelope.payload.providerAgentId,
        idempotencyKey,
      );
      if (prior) {
        if (prior.requestHash !== requestHash) {
          throw new RegistrationError(
            409,
            "IDEMPOTENCY_KEY_REUSED",
            "The idempotency key was already used for a different request.",
          );
        }
        return { created: false, registration: registrationView(prior) };
      }
      if (await this.store.getPendingByServiceId(envelope.payload.serviceId)) {
        throw new RegistrationError(
          409,
          "REGISTRATION_REVISION_PENDING",
          "This service already has a prepared registration revision; resume it.",
        );
      }

      let service: MarketplaceServiceRecord;
      try {
        service = await this.marketplace.getService(envelope.payload.serviceId);
      } catch {
        throw new RegistrationError(
          502,
          "SERVICE_CHAIN_READ_FAILED",
          "The finalized service record is temporarily unavailable.",
        );
      }
      assertServiceMatches(service, envelope.payload);
      let rawCard: unknown;
      try {
        rawCard = await this.cardLoader(service.serviceUri);
      } catch {
        throw new RegistrationError(
          422,
          "AGENT_CARD_FETCH_FAILED",
          "The chain-recorded Agent Card could not be fetched safely.",
        );
      }
      let card: ProviderServiceCard;
      try {
        card = parseProviderServiceCard(rawCard, {
          providerAgentId: envelope.payload.providerAgentId,
          serviceId: envelope.payload.serviceId,
          serviceSlug: envelope.payload.serviceSlug,
          serviceVersion: envelope.payload.serviceVersion,
          agentCardUrl: service.serviceUri,
        });
      } catch (error) {
        // The reason is the provider's own card content — actionable for
        // them, sensitive to no one. Bounded to a safe charset and length.
        const reason = error instanceof Error &&
          /^[\x20-\x7e]{1,160}$/.test(error.message)
          ? `: ${error.message}`
          : "";
        throw new RegistrationError(
          422,
          "AGENT_CARD_INVALID",
          `The chain-recorded Agent Card does not satisfy the published contract${reason}.`,
        );
      }
      let validated;
      try {
        validated = validateServiceRegistrationContract({
          intent: envelope,
          card,
          agentWallet,
          service,
          config: this.config,
          railConfig: this.railConfig,
        });
      } catch {
        throw new RegistrationError(
          409,
          "REGISTRATION_CONTRACT_MISMATCH",
          "The signed intent does not match the current service, card, payee, or rail policy.",
        );
      }

      const active = await this.store.getActiveByServiceId(
        envelope.payload.serviceId,
      );
      if (
        active &&
        active.card.serviceContractHash === card.serviceContractHash &&
        active.prepared.railPolicyHash === validated.policy.policyVersionHash &&
        getAddress(active.providerOwner) === owner &&
        getAddress(active.providerAgentWallet) === agentWallet &&
        getAddress(active.providerPayee) === validated.providerPayee &&
        active.agentCardUrl === service.serviceUri &&
        getAddress(active.serviceWallet) === getAddress(service.serviceWallet)
      ) {
        await this.store.refreshed({
          registrationId: active.registrationId,
          card,
          cardHash: canonicalHash(card),
          chainActive: true,
          listingAvailability: listingAvailability(active, card),
        });
        return {
          created: false,
          registration: registrationView(
            (await this.store.get(active.registrationId))!,
          ),
        };
      }

      const registrationId = randomUUID();
      let prepared;
      try {
        prepared = await prepareServiceRegistration({
          registrationId,
          intent: envelope,
          card,
          agentWallet,
          service,
          config: this.config,
          railConfig: this.railConfig,
          prior: active,
        });
      } catch (error) {
        if (error instanceof SignerUnavailable) {
          throw new RegistrationError(503, "REGISTRATION_SIGNER_UNAVAILABLE",
            "The gateway could not sign the registration preparation right now; retry later.");
        }
        if (error instanceof SignerRefused) {
          throw new RegistrationError(500, "REGISTRATION_SIGNER_REFUSED",
            "The gateway's signer refused the registration preparation; the gateway operator must act.");
        }
        throw new RegistrationError(
          409,
          "REGISTRATION_CONTRACT_MISMATCH",
          "The signed intent does not match the current service, card, payee, or rail policy.",
        );
      }
      try {
        const saved = await this.store.create({
          intent: envelope,
          requestHash,
          idempotencyKey,
          serviceId: envelope.payload.serviceId,
          card,
          cardHash: canonicalHash(card),
          prepared,
          providerOwner: owner,
          providerAgentWallet: agentWallet,
          providerSigner: signer,
          supersedesRegistrationId: active?.registrationId ?? null,
        });
        return {
          created: saved.created,
          registration: registrationView(saved.record),
        };
      } catch (error) {
        if (error instanceof Error && error.message === "IDEMPOTENCY_KEY_REUSED") {
          throw new RegistrationError(409, error.message, "The idempotency key is already in use.");
        }
        if (
          error && typeof error === "object" &&
          (error as { code?: unknown }).code === "23505"
        ) {
          throw new RegistrationError(
            409,
            "REGISTRATION_REVISION_PENDING",
            "Another registration revision for this service is already pending.",
          );
        }
        throw error;
      }
    });
  }

  async get(registrationId: string) {
    const record = await this.store.get(registrationId);
    if (!record) throw new RegistrationError(404, "REGISTRATION_NOT_FOUND", "Registration not found.");
    if (record.state !== "ACTIVE") return registrationView(record);
    return this.activeView(record);
  }

  async submitEvidence(registrationId: string, raw: unknown) {
    const record = await this.store.get(registrationId);
    if (!record) throw new RegistrationError(404, "REGISTRATION_NOT_FOUND", "Registration not found.");
    if (
      record.state === "REJECTED" &&
      record.lastRefreshErrorCode === "PREPARED_REGISTRATION_DRIFT"
    ) throw new RegistrationError(
      409,
      "PREPARED_REGISTRATION_DRIFT",
      "The prepared registration no longer matches current chain or card authority.",
    );

    const persistedReplay =
      record.evidence !== null &&
      canonicalHash(raw) === canonicalHash(record.evidence);
    if (record.state === "ACTIVE" && persistedReplay) {
      return this.activeView(record);
    }

    let evidence: ProviderServiceRegistrationEvidenceEnvelope;
    if (persistedReplay) {
      evidence = record.evidence!;
    } else {
      try {
        evidence = (await verifyRegistrationEvidence({
          raw,
          providerAgentId: record.providerAgentId,
          config: this.config,
          railConfig: this.railConfig,
          marketplace: this.marketplace,
        })).envelope;
      } catch (error) {
        const reason = registrationAuthReason(error);
        logger.warn("registration evidence authentication failed", {
          registrationId,
          reason,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        throw new RegistrationError(
          401,
          "EVIDENCE_AUTH_INVALID",
          "Registration evidence authentication failed.",
          reason,
        );
      }
    }
    if (
      evidence.payload.registrationId !== registrationId ||
      evidence.payload.preparedRegistrationHash !== canonicalHash(record.prepared)
    ) throw new RegistrationError(
      409,
      "EVIDENCE_BINDING_MISMATCH",
      "Evidence does not bind this exact prepared registration.",
    );
    if (record.state === "ACTIVE") {
      if (record.evidence && sameTransactions(record.evidence, evidence)) {
        return this.activeView(record);
      }
      throw new RegistrationError(409, "REGISTRATION_ALREADY_ACTIVE", "Registration is already active.");
    }
    if (
      !["PREPARED", "EVIDENCE_PENDING"].includes(record.state) ||
      (!persistedReplay &&
        record.state !== evidence.payload.expectedState)
    ) throw new RegistrationError(
      409,
      "REGISTRATION_STATE_CONFLICT",
      "Evidence continuation does not match the current workflow state.",
    );
    const pending = persistedReplay
      ? record
      : await this.recordEvidencePending(registrationId, evidence);
    // Verification reads the chain for every paid listing, which can far
    // outlive a client's request budget: accept the evidence now (202) and
    // verify + activate asynchronously. The provider polls the registration
    // and re-posts the same envelope to re-kick after a transient failure.
    this.kickEvidenceVerification(registrationId, pending, evidence);
    return registrationView(pending);
  }

  private kickEvidenceVerification(
    registrationId: string,
    pending: StoredRegistration,
    evidence: ProviderServiceRegistrationEvidenceEnvelope,
  ): void {
    if (this.evidenceWork.has(registrationId)) return;
    const work = (async () => {
      const checkpoints = await this.evidenceVerifier.verify(pending, evidence);
      await this.requirePreparedRegistrationCurrent(pending);
      const commitments = await this.runtimeCommitmentsFor(pending);
      await this.store.activate(
        registrationId,
        commitments,
        [...checkpoints].map(([listingId, checkpoint]) => ({ listingId, checkpoint })),
      );
      // The activation is complete: a failed read or listener never reports it failed.
      const listener = this.activationListener;
      if (listener) {
        const activated = await this.store.get(registrationId).catch(() => null);
        if (activated?.state === "ACTIVE") {
          try { listener(activated); } catch { /* the listener reports its own failures */ }
        }
      }
    })().catch((error: unknown) => {
      logger.warn("registration evidence verification failed; awaiting resubmission", {
        registrationId,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }).finally(() => {
      this.evidenceWork.delete(registrationId);
    });
    this.evidenceWork.set(registrationId, work);
  }

  /**
   * Called with each registration this process activates, once it is ACTIVE.
   * The listener must not throw or wait: activation is already complete.
   */
  onActivated(listener: (record: StoredRegistration) => void): void {
    this.activationListener = listener;
  }

  /** Await in-flight evidence verification (deterministic tests, shutdown). */
  async settleEvidenceVerification(registrationId?: string): Promise<void> {
    if (registrationId !== undefined) {
      await this.evidenceWork.get(registrationId);
      return;
    }
    await Promise.all([...this.evidenceWork.values()]);
  }

  // Every ACTIVE response carries the per-listing runtime commitments, so a
  // provider recovering after any crash always receives the values it must
  // cross-check before promoting its own catalog.
  private async activeView(record: StoredRegistration) {
    const commitments = (await this.store.listingCommitments(
      record.prepared.listings.map((listing) => listing.listingId),
    )).filter((item) => item.runtimeCommitmentHash !== null);
    return {
      ...registrationView(record),
      runtimeCommitments: commitments.map((item) => ({
        listingId: item.listingId,
        runtimeCommitmentHash: item.runtimeCommitmentHash!,
      })),
    };
  }

  // The runtime commitment fixes each listing head's immutable identity at
  // activation. Reused listings return their PERSISTED commitment verbatim —
  // nothing is reconstructed from the current registration — so a changed
  // sibling can never rotate them; the builder runs only for new admissions.
  private async runtimeCommitmentsFor(record: StoredRegistration): Promise<Array<{
    listingId: string;
    runtimeCommitmentHash: `0x${string}`;
    runtimeCommitment: unknown;
  }>> {
    const persisted = new Map(
      (await this.store.listingCommitments(
        record.prepared.listings
          .filter((listing) => listing.reused)
          .map((listing) => listing.listingId),
      ))
        .filter((item) =>
          item.runtimeCommitmentHash !== null && item.runtimeCommitment !== null)
        .map((item) => [item.listingId, item] as const),
    );
    const policy = dynamicRegistrationPolicy(this.config, this.railConfig);
    return record.prepared.listings.map((listing) => {
      const verbatim = listing.reused ? persisted.get(listing.listingId) : undefined;
      if (verbatim) {
        return {
          listingId: listing.listingId,
          runtimeCommitmentHash: verbatim.runtimeCommitmentHash!,
          runtimeCommitment: verbatim.runtimeCommitment,
        };
      }
      const commitment = buildRuntimeListingCommitment({
        environment: this.railConfig.environment,
        chainId: this.config.chainId,
        gatewayAudience: this.config.publicUrl,
        providerAgentId: record.providerAgentId,
        serviceId: record.serviceId,
        currentProviderIntentHash: record.prepared.providerIntentHash,
        currentProviderPayee: getAddress(record.providerPayee),
        policy: {
          canonicalToken: policy.canonicalToken,
          daskiCommissionReceiver: policy.daskiCommissionReceiver,
          commissionBps: policy.commissionBps,
          policyVersionHash: policy.policyVersionHash,
          splitterFactory: policy.splitterFactory,
        },
        listing: {
          listingId: listing.listingId,
          listingKey: listing.listingKey,
          skillId: listing.skillId,
          skillContractHash: listing.skillContractHash,
          paymentRequired: listing.paymentRequired,
          splitterAddress: listing.splitterAddress,
          preparation: listing.preparation,
          controlProfile: listing.controlProfile,
        },
      });
      return {
        listingId: listing.listingId,
        runtimeCommitmentHash: runtimeCommitmentHash(commitment),
        runtimeCommitment: commitment,
      };
    });
  }

  private async recordEvidencePending(
    registrationId: string,
    evidence: ProviderServiceRegistrationEvidenceEnvelope,
  ): Promise<StoredRegistration> {
    try {
      return await this.store.recordEvidencePending({
        registrationId,
        evidence,
      });
    } catch {
      throw new RegistrationError(
        409,
        "REGISTRATION_STATE_CONFLICT",
        "Registration state does not accept this evidence.",
      );
    }
  }

  private async requirePreparedRegistrationCurrent(
    record: StoredRegistration,
  ): Promise<void> {
    try {
      await this.assertPreparedRegistrationCurrent(record);
    } catch (error) {
      if (error instanceof PreparedRegistrationDrift) {
        await this.store.rejectPending(
          record.registrationId,
          "PREPARED_REGISTRATION_DRIFT",
        );
        throw new RegistrationError(
          409,
          "PREPARED_REGISTRATION_DRIFT",
          "The prepared registration no longer matches current chain or card authority.",
        );
      }
      throw new RegistrationError(
        409,
        "EVIDENCE_NOT_FINAL",
        "Current finalized service and card authority could not be revalidated; retry later.",
      );
    }
  }

  private async assertPreparedRegistrationCurrent(
    record: StoredRegistration,
  ): Promise<void> {
    let service: MarketplaceServiceRecord;
    let rawProvider: unknown;
    try {
      [service, rawProvider] = await Promise.all([
        this.marketplace.getService(record.serviceId),
        this.marketplace.getProvider(BigInt(record.providerAgentId)),
      ]);
    } catch {
      throw new Error("current registration authority is unavailable");
    }
    let authority: ProviderAuthority;
    try {
      authority = providerAuthority(rawProvider, record.providerAgentId);
      assertServiceMatches(service, {
        providerAgentId: record.providerAgentId,
        serviceId: record.serviceId,
        serviceSlug: record.serviceSlug,
        serviceVersion: record.serviceVersion,
      });
    } catch {
      throw new PreparedRegistrationDrift();
    }
    const expectedPayee = service.serviceWallet.toLowerCase() === ZERO_ADDRESS
      ? authority.agentWallet
      : getAddress(service.serviceWallet);
    if (
      authority.owner !== getAddress(record.providerOwner) ||
      authority.agentWallet !== getAddress(record.providerAgentWallet) ||
      ![authority.owner, authority.agentWallet]
        .includes(getAddress(record.providerSigner)) ||
      service.serviceUri !== record.agentCardUrl ||
      getAddress(service.serviceWallet) !== getAddress(record.serviceWallet) ||
      expectedPayee !== getAddress(record.providerPayee) ||
      record.prepared.providerIntentHash !== canonicalHash(record.intent)
    ) throw new PreparedRegistrationDrift();

    let rawCard: unknown;
    try {
      rawCard = await this.cardLoader(service.serviceUri);
    } catch {
      throw new Error("current registration card is unavailable");
    }
    let card: ProviderServiceCard;
    try {
      card = parseProviderServiceCard(rawCard, {
        providerAgentId: record.providerAgentId,
        serviceId: record.serviceId,
        serviceSlug: record.serviceSlug,
        serviceVersion: record.serviceVersion,
        agentCardUrl: record.agentCardUrl,
      });
    } catch {
      throw new PreparedRegistrationDrift();
    }
    const policy = dynamicRegistrationPolicy(this.config, this.railConfig);
    if (
      card.serviceContractHash !== record.card.serviceContractHash ||
      card.serviceContractHash !== record.intent.payload.serviceContractHash ||
      record.prepared.railPolicyHash !== policy.policyVersionHash
    ) throw new PreparedRegistrationDrift();

  }
  async setVisibility(registrationId: string, visible: boolean) {
    if (!await this.store.setVisibility(registrationId, visible, "catalog-operator")) {
      throw new RegistrationError(404, "REGISTRATION_NOT_FOUND", "Active registration not found.");
    }
    return this.get(registrationId);
  }

  async publicArtifact(hash: Hex) {
    const artifact = await this.store.getArtifact(hash);
    if (!artifact) {
      throw new RegistrationError(404, "ARTIFACT_NOT_FOUND", "Artifact not found.");
    }
    return artifact;
  }

  async listOperator(hidden: boolean, limit: number, after: string | null) {
    const records = await this.store.listOperator(hidden, limit + 1, after);
    const page = records.slice(0, limit);
    return {
      services: page.map((record) => ({
        registrationId: record.registrationId,
        providerAgentId: record.providerAgentId,
        serviceId: record.serviceId,
        serviceSlug: record.serviceSlug,
        serviceVersion: record.serviceVersion,
        state: record.state,
        marketplaceEnabled: record.marketplaceEnabled,
        marketplaceEnabledBy: record.marketplaceEnabledBy,
        marketplaceEnabledAt: record.marketplaceEnabledAt.toISOString(),
      })),
      nextCursor: records.length > limit ? page[page.length - 1]!.registrationId : null,
    };
  }

  async listPublic(limit: number, providerAgentId: string | null = null) {
    const [records, actions] = await Promise.all([
      this.store.listPublic(limit, providerAgentId),
      this.activeAssetActions(),
    ]);
    const providers = await this.providerPresentations.presentations(
      records.map((record) => record.providerAgentId),
    );
    return {
      services: records.map((record) => publicServiceView(
        record,
        new Map(),
        actions.get(record.providerAgentId),
        providers.get(record.providerAgentId),
      )),
    };
  }

  // Each provider's currently admitted asset actions, checked the way the
  // gateway resolves an action (StandardAssetFederation, StandardAssetActions):
  // the current admission must be one this manifest carries, with its control
  // profile, servicing enabled and past its validFrom; the catalog is the one
  // it binds; each action is past its validFrom and matches its definition
  // hash. Neither expires. A display enrichment: a failed read leaves the
  // public views without owner actions.
  private async activeAssetActions(): Promise<ReadonlyMap<string, AssetActionDefinitionV1[]>> {
    const actions = new Map<string, AssetActionDefinitionV1[]>();
    try {
      const manifest = this.railConfig.manifest;
      if (!manifest?.actionCatalogs?.length) return actions;
      const now = Math.floor(Date.now() / 1_000);
      const admissions = await this.store.currentServicingAdmissions() as
        SignedEnvelope<ProviderServicingAdmissionV1>[];
      for (const admission of admissions) {
        const payload = admission?.payload;
        if (
          !payload?.servicingEnabled || payload.validFrom > now
        ) continue;
        const admissionHash = canonicalHash(admission);
        if (!manifest.servicingAdmissions.some((item) => envelopeHash(item) === admissionHash)) continue;
        if (!manifest.providerControlProfiles.some((item) =>
          item.payload.providerAgentId === payload.providerAgentId &&
          envelopeHash(item) === payload.providerControlProfileHash)) continue;
        const catalog = manifest.actionCatalogs.find((item) =>
          item.payload.providerAgentId === payload.providerAgentId &&
          envelopeHash(item) === payload.actionCatalogHash);
        if (!catalog) continue;
        actions.set(payload.providerAgentId, catalog.payload.actions.filter((action) => {
          if (action.validFrom > now) return false;
          const { actionDefinitionHash, ...preimage } = action;
          return actionDefinitionHash === canonicalHash(preimage);
        }));
      }
    } catch (error) {
      logger.warn("public owner actions unavailable", {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return new Map();
    }
    return actions;
  }

  async getPublic(serviceId: Hex) {
    const record = await this.store.getPublicByServiceId(serviceId);
    if (!record) throw new RegistrationError(404, "SERVICE_NOT_FOUND", "Visible service not found.");
    const actions = await this.activeAssetActions();
    const commitments = new Map(
      (await this.store.listingCommitments(
        record.prepared.listings.map((listing) => listing.listingId),
      ))
        .filter((item) => item.runtimeCommitmentHash !== null)
        .map((item) => [item.listingId, {
          runtimeCommitmentHash: item.runtimeCommitmentHash!,
          runtimeCommitment: item.runtimeCommitment,
        }] as const),
    );
    const [providers, reputation] = await Promise.all([
      this.providerPresentations.presentations([record.providerAgentId]),
      this.publicReputation(record),
    ]);
    return {
      ...publicServiceView(
        record,
        commitments,
        actions.get(record.providerAgentId),
        providers.get(record.providerAgentId),
      ),
      ...reputation,
    };
  }

  // Separate provider- and service-scoped blocks on the detail view, read
  // through the public reader: the shared chain cache, not the live reads
  // authority makes. On 2026-10-10 three detail pages read live queued
  // their fifteen reads apiece behind the catalog refresh in the endpoint's
  // one paced lane, past the website's 10-second timeout, and its retries
  // queued behind the abandoned first copies; a cached read is shared, so a
  // retry joins the read already in flight. Each block's additive `recovered`
  // figure is read afterwards, at that block's own safe block. Reputation is
  // a nullable enrichment: a read failure must never take the public catalog
  // down with it, and a failed recovered read only leaves `recovered` null.
  private async publicReputation(record: StoredRegistration): Promise<{
    providerReputation: Record<string, string | null> | null;
    serviceReputation: Record<string, string | null> | null;
  }> {
    let providerBlock: Record<string, string> | null;
    let serviceBlock: Record<string, string> | null;
    try {
      const [provider, service] = await Promise.all([
        this.publicMarketplace.getProvider(BigInt(record.providerAgentId)),
        this.publicMarketplace.getService(record.serviceId),
      ]);
      providerBlock = (provider as {
        standardReputation?: Record<string, string>;
      } | null)?.standardReputation ?? null;
      serviceBlock = service.standardReputation ?? null;
    } catch {
      return { providerReputation: null, serviceReputation: null };
    }
    const [providerReputation, serviceReputation] = await Promise.all([
      providerBlock && withRecovered(
        this.publicMarketplace,
        { kind: "provider", agentId: BigInt(record.providerAgentId) },
        providerBlock,
      ),
      serviceBlock && withRecovered(
        this.publicMarketplace,
        { kind: "service", serviceId: record.serviceId },
        serviceBlock,
      ),
    ]);
    return { providerReputation, serviceReputation };
  }

  /** One synchronous card refresh, used by checkout to satisfy the §10
   *  purchase-freshness fence when the periodic loop has not run recently. */
  refreshRegistration(record: StoredRegistration): Promise<void> {
    return this.refreshOne(record);
  }

  private async retainExecutableContract(record: StoredRegistration, code: string): Promise<boolean> {
    try {
      // Fetch from the recorded trusted origin, never a drifting card's endpoint.
      const raw = await this.cardLoader(new URL("/standard-rail/outcomes", record.card.standardRail.origin).toString());
      const response = raw as { providerAudience?: unknown; outcomes?: unknown };
      if (response.providerAudience !== record.card.standardRail.providerAudience || !Array.isArray(response.outcomes)) return false;
      const commitments = await this.store.listingCommitments(record.prepared.listings
        .filter(item => item.paymentRequired).map(item => item.listingId));
      if (commitments.length !== record.prepared.listings.filter(item => item.paymentRequired).length) return false;
      if (!commitments.every(item => item.runtimeCommitmentHash && (response.outcomes as unknown[]).some((rawOutcome: unknown) => {
        const outcome = rawOutcome as { listingManifestHash?: unknown; executable?: unknown };
        return outcome.listingManifestHash === item.runtimeCommitmentHash && outcome.executable === true;
      }))) return false;
      await this.store.retainDuringContractDrift(record.registrationId, code);
      logger.warn("dynamic catalog retains executable prior contract", {
        registrationId: record.registrationId, serviceSlug: record.serviceSlug, code,
      });
      return true;
    } catch { return false; }
  }

  private async refreshOne(record: StoredRegistration): Promise<void> {
    // A schema that overran the validation budget is immutable for this
    // registration (a changed skill contract set is CARD_CONTRACT_DRIFT), so
    // the quarantine holds until the provider registers a corrected version.
    if (record.lastRefreshErrorCode === SCHEMA_BUDGET_QUARANTINE_CODE) {
      // Recorded as an attempt so the record rotates to the back of the
      // refresh queue instead of occupying a slot in every batch.
      await this.store.refreshFailed(record.registrationId, SCHEMA_BUDGET_QUARANTINE_CODE);
      return;
    }
    let service: MarketplaceServiceRow;
    let rawProvider: unknown;
    try {
      // One block read and one multicall of exactly the facts checked below.
      ({ service, provider: rawProvider } = await this.marketplace.getRegistrationAuthority(
        BigInt(record.providerAgentId),
        record.serviceId,
      ));
    } catch {
      await this.store.refreshFailed(record.registrationId, "CHAIN_AUTHORITY_UNAVAILABLE");
      return;
    }
    let authority: ProviderAuthority;
    try {
      authority = providerAuthority(rawProvider, record.providerAgentId);
    } catch {
      // A successful read reporting revoked authority closes commerce now;
      // an RPC outage above only lets the last successful validation expire.
      logger.error("dynamic catalog quarantine", {
        registrationId: record.registrationId,
        serviceSlug: record.serviceSlug,
        code: "CHAIN_AUTHORITY_DRIFT",
      });
      await this.store.stopNewCommerce(record.registrationId, "CHAIN_AUTHORITY_DRIFT", false);
      return;
    }
    const expectedPayee = service.serviceWallet.toLowerCase() === ZERO_ADDRESS
      ? authority.agentWallet
      : getAddress(service.serviceWallet);
    const authorityMatches =
      authority.owner === getAddress(record.providerOwner) &&
      authority.agentWallet === getAddress(record.providerAgentWallet);
    try {
      assertServiceMatches(service, {
        providerAgentId: record.providerAgentId,
        serviceId: record.serviceId,
        serviceSlug: record.serviceSlug,
        serviceVersion: record.serviceVersion,
      });
    } catch {
      logger.error("dynamic catalog quarantine", {
        registrationId: record.registrationId,
        serviceSlug: record.serviceSlug,
        code: "CHAIN_SERVICE_DRIFT",
      });
      await this.store.stopNewCommerce(record.registrationId, "CHAIN_SERVICE_DRIFT", false);
      return;
    }
    if (
      !authorityMatches ||
      service.serviceUri !== record.agentCardUrl ||
      getAddress(service.serviceWallet) !== getAddress(record.serviceWallet) ||
      expectedPayee !== getAddress(record.providerPayee)
    ) {
      logger.error("dynamic catalog quarantine", {
        registrationId: record.registrationId,
        serviceSlug: record.serviceSlug,
        code: "CHAIN_AUTHORITY_DRIFT",
      });
      await this.store.stopNewCommerce(record.registrationId, "CHAIN_AUTHORITY_DRIFT", true);
      return;
    }
    let rawCard: unknown;
    try {
      rawCard = await this.cardLoader(service.serviceUri);
    } catch {
      logger.warn("dynamic catalog refresh could not load the agent card", {
        registrationId: record.registrationId,
        serviceSlug: record.serviceSlug,
        code: "AGENT_CARD_UNAVAILABLE",
      });
      await this.store.refreshFailed(record.registrationId, "AGENT_CARD_UNAVAILABLE");
      return;
    }
    let card: ProviderServiceCard;
    try {
      card = parseProviderServiceCard(rawCard, {
        providerAgentId: record.providerAgentId,
        serviceId: record.serviceId,
        serviceSlug: record.serviceSlug,
        serviceVersion: record.serviceVersion,
        agentCardUrl: record.agentCardUrl,
      });
    } catch {
      logger.error("dynamic catalog quarantine", {
        registrationId: record.registrationId,
        serviceSlug: record.serviceSlug,
        code: "AGENT_CARD_INVALID",
      });
      if (await this.retainExecutableContract(record, "AGENT_CARD_INVALID")) return;
      await this.store.stopNewCommerce(record.registrationId, "AGENT_CARD_INVALID", true);
      return;
    }
    if (
      card.serviceContractHash !== record.card.serviceContractHash
    ) {
      logger.error("dynamic catalog quarantine", {
        registrationId: record.registrationId,
        serviceSlug: record.serviceSlug,
        code: "CARD_CONTRACT_DRIFT",
      });
      if (await this.retainExecutableContract(record, "CARD_CONTRACT_DRIFT")) return;
      await this.store.stopNewCommerce(record.registrationId, "CARD_CONTRACT_DRIFT", true);
      return;
    }
    await this.store.refreshed({
      registrationId: record.registrationId,
      card,
      cardHash: canonicalHash(card),
      chainActive: true,
      listingAvailability: listingAvailability(record, card),
    });
  }

  private async refreshBatch(): Promise<void> {
    for (const record of await this.store.listRefreshCandidates(25)) {
      try {
        await this.refreshOne(record);
      } catch {
        logger.warn("dynamic catalog refresh failed safely", {
          registrationId: record.registrationId,
        });
      }
    }
  }

  start(): void {
    if (this.refreshTimer) return;
    const run = () => {
      if (!this.refreshWork) {
        this.refreshWork = this.refreshBatch().finally(() => {
          this.refreshWork = null;
        });
      }
    };
    run();
    this.refreshTimer = setInterval(run, this.config.catalogRefreshIntervalMs);
    this.refreshTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    await this.refreshWork;
  }
}
