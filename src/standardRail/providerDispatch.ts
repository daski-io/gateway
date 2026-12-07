import { randomBytes } from "node:crypto";
import {
  recoverMessageAddress,
  type Hex,
} from "viem";
import type { Config } from "../config.js";
import { discardResponseBody, readBoundedJsonResponse } from "./boundedJson.js";
import { canonicalHash } from "./canonical.js";
import type { StandardRailConfig } from "./config.js";
import { MAX_FIRST_DISPATCH_QUOTE_AGE_SECONDS } from "./dispatchQuoteAge.js";
import type { EvidenceResult, ReleaseEvidenceResult } from "./evidence.js";
import { StandardRailJournal } from "./journal.js";
import { isReputationEligiblePayer } from "./reputationEligibility.js";
import { signEnvelope } from "./signing.js";
import { StandardRailStore } from "./store.js";
import type {
  DispatchStatusQueryV1,
  SignedEnvelope,
  StandardListing,
  StandardOrderRecord,
  StandardRailDispatchV2,
} from "./types.js";
import { buildStandardEvidenceBundleV2 } from "./wireContracts.js";
import { operationsSchema } from "./operationsSchema.js";
import { providerSignatureAccepted, type ProviderAgentWallets } from "./providerAuthority.js";
import {
  FRESH_STATUS_QUERY_SECONDS,
  REUSABLE_STATUS_QUERY_SECONDS,
  STATUS_REUSE_HEADER,
  StatusQueryReuse,
} from "./statusReuse.js";

const ZERO_HASH = `0x${"00".repeat(32)}` as Hex;
// A dispatch envelope the provider could still be accepting is never replaced:
// past its validBefore and this margin, no request carrying it can land.
const DISPATCH_EXPIRY_GRACE_SECONDS = 60;

/** The provider answered a dispatch status query with a structured 404: it holds no record of that dispatch. */
class ProviderDispatchUnknown extends Error {
  constructor(readonly status: number, readonly reason: unknown) {
    super("PROVIDER_DISPATCH_STATUS_UNAVAILABLE");
  }
}

/**
 * No status came back that could stand against stored evidence: the provider
 * was unreachable, failed, or sent an unreadable body. An explicit no-claim 404
 * and a 409 conflict are the provider's own statements and are not this.
 */
export class ProviderDispatchStatusUnavailable extends Error {
  constructor(cause?: unknown) {
    super("PROVIDER_DISPATCH_STATUS_UNAVAILABLE", { cause });
  }
}

/**
 * A status answer and whether the provider may have repeated an answer it
 * signed earlier: only for a long-lived question, and only when this answer
 * carries the reuse header.
 */
interface DispatchStatusRead {
  value: unknown;
  reusedAnswerAllowed: boolean;
}

type ProviderFetch = (
  listing: StandardListing,
  endpoint: string,
  init: RequestInit,
) => Promise<Response>;

function assertExactKeys(
  value: unknown,
  expected: readonly string[],
  label: string,
): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const actual = Object.keys(value).sort();
  const required = [...expected].sort();
  if (
    actual.length !== required.length ||
    actual.some((key, index) => key !== required[index])
  ) {
    throw new Error(`${label} fields are invalid`);
  }
}

export class StandardProviderDispatch {
  constructor(
    private readonly appConfig: Pick<Config, "chainId">,
    private readonly railConfig: StandardRailConfig,
    private readonly journal: StandardRailJournal,
    private readonly store: StandardRailStore,
    private readonly providerFetch: ProviderFetch,
    private readonly railProfileHash: Hex,
    private readonly providerWallets: ProviderAgentWallets,
    private readonly statusReuse = new StatusQueryReuse(),
  ) {}

  async dispatch(
    order: StandardOrderRecord,
    listing: StandardListing,
    request: unknown,
    confirmationHash: Hex,
    evidenceBundle: { deposit: EvidenceResult; release: ReleaseEvidenceResult },
  ): Promise<StandardOrderRecord> {
    if (
      !order.payer || !order.settlementTxHash || !order.depositEvidenceHash ||
      !order.releaseTxHash || !order.releaseEvidenceHash ||
      !order.providerNetAmount || !order.daskiCommissionAmount ||
      order.settlementTxHash !== evidenceBundle.deposit.transactionHash ||
      order.depositEvidenceHash !== evidenceBundle.deposit.evidenceHash ||
      order.releaseTxHash !== evidenceBundle.release.transactionHash ||
      order.releaseEvidenceHash !== evidenceBundle.release.evidenceHash ||
      order.providerNetAmount !== evidenceBundle.release.providerNetAmount.toString() ||
      order.daskiCommissionAmount !==
        evidenceBundle.release.daskiCommissionAmount.toString()
    ) throw new Error("Dispatch evidence does not match the order");
    const payer = order.payer;
    const providerNetAmount = order.providerNetAmount;
    const daskiCommissionAmount = order.daskiCommissionAmount;
    const wireEvidenceBundle = buildStandardEvidenceBundleV2(
      evidenceBundle.deposit,
      evidenceBundle.release,
    );
    const buildPayload = (
      nonce: Hex,
      issuedAt: number,
      validBefore: number,
      providerRequest: unknown,
    ): StandardRailDispatchV2 => ({
      environment: this.railConfig.environment,
      chainId: this.appConfig.chainId,
      gatewayAudience: this.railConfig.gatewayAudience,
      providerAudience: listing.providerControlProfile.payload.providerAudience,
      providerControlProfileHash:
        listing.commitment.payload.providerControlProfileHash,
      orderId: order.orderId,
      orderKey: order.orderKey,
      serviceId: listing.commitment.payload.serviceId,
      reputationEligible: isReputationEligiblePayer(
        payer,
        listing,
        this.railConfig,
      ),
      reputationContract: this.railConfig.reputationContract,
      outcomeSchemaUid: this.railConfig.reputationOutcomeSchemaUid,
      dispatchNonce: nonce,
      payer,
      listingManifestHash: order.listingManifestHash,
      providerOfferHash: order.providerOfferHash,
      quoteHash: order.quoteHash,
      bindingProfile: listing.commitment.payload.bindingProfile,
      canonicalRequestHash: order.canonicalRequestHash,
      orderNonce: order.orderNonce,
      buyerIdentityProofHash: ZERO_HASH,
      activeRailProfileHash: this.railProfileHash,
      facilitatorConfirmationHash: confirmationHash,
      settlementTxHash: wireEvidenceBundle.deposit.transactionHash,
      depositEvidenceHash: wireEvidenceBundle.deposit.evidenceHash,
      depositBlockNumber: wireEvidenceBundle.deposit.blockNumber,
      depositBlockHash: wireEvidenceBundle.deposit.blockHash,
      depositTransactionIndex: wireEvidenceBundle.deposit.transactionIndex,
      depositLogIndex: wireEvidenceBundle.deposit.logIndex,
      releaseTxHash: wireEvidenceBundle.release.transactionHash,
      releaseEvidenceHash: wireEvidenceBundle.release.evidenceHash,
      releaseBlockNumber: wireEvidenceBundle.release.blockNumber,
      releaseBlockHash: wireEvidenceBundle.release.blockHash,
      releaseTransactionIndex: wireEvidenceBundle.release.transactionIndex,
      releaseLogIndex: wireEvidenceBundle.release.logIndex,
      releaseSequence: wireEvidenceBundle.release.releaseSequence,
      grossAmount: order.grossAmount,
      providerNetAmount,
      daskiCommissionAmount,
      canonicalProviderRequestHash: canonicalHash(providerRequest),
      dispatchDeadlineSeconds: listing.deadlinePolicy.dispatchSeconds,
      issuedAt,
      validBefore,
    });
    const recovery = await this.journal.dispatchRecovery(order.orderId);
    if (Date.now() >= recovery.started_at.getTime() + listing.deadlinePolicy.fulfillmentSeconds * 1_000) {
      return this.store.transition(order, "PROVIDER_FAILED", "provider_dispatch_fulfillment_deadline_elapsed");
    }
    if (recovery.retry_pending && Date.now() < recovery.next_attempt_at.getTime()) return order;
    const persisted = await this.journal.dispatchClaim(order.orderId);
    const mayInvokeProvider = persisted === null || recovery.retry_pending;
    let dispatch: SignedEnvelope<StandardRailDispatchV2, 2>;
    let dispatchHash: Hex;
    let effectiveRequest = request;
    if (persisted && !recovery.retry_pending) {
      dispatch = persisted.dispatch;
      dispatchHash = canonicalHash(dispatch);
      effectiveRequest = persisted.request;
      const expectedPayload = buildPayload(
        dispatch.payload.dispatchNonce,
        dispatch.payload.issuedAt,
        dispatch.payload.validBefore,
        effectiveRequest,
      );
      if (
        dispatch.payload.validBefore !==
          dispatch.payload.issuedAt + listing.deadlinePolicy.dispatchSeconds ||
        canonicalHash(dispatch.payload) !== canonicalHash(expectedPayload)
      ) throw new Error("Persisted dispatch does not match the order");
    } else {
      const now = Math.floor(Date.now() / 1_000);
      // Providers retire a quote once no new dispatch for it can arrive: past
      // the bound nothing is signed, persisted or sent, and the paid order
      // waits for an operator. The envelope's issuedAt is this same instant.
      const quoteValidBefore = order.quote.payload.validBefore;
      if (!Number.isSafeInteger(quoteValidBefore)) throw new Error("Order quote validity is invalid");
      if (now > quoteValidBefore + MAX_FIRST_DISPATCH_QUOTE_AGE_SECONDS) {
        return this.store.transition(order, "LEGAL_HOLD", "first_dispatch_quote_age_exceeded");
      }
      const nonce = `0x${randomBytes(32).toString("hex")}` as Hex;
      const payload = buildPayload(
        nonce,
        now,
        now + listing.deadlinePolicy.dispatchSeconds,
        request,
      );
      dispatch = await signEnvelope<StandardRailDispatchV2, 2>({
        artifactType: "StandardRailDispatchV2",
        schemaVersion: 2,
        environment: this.railConfig.environment,
        chainId: this.appConfig.chainId,
        audience: listing.providerControlProfile.payload.providerAudience,
        signerKeyId: "gateway-dispatch",
        account: this.railConfig.signers.artifact("gateway-dispatch").account,
        issuedAt: now,
        validBefore: now + listing.deadlinePolicy.dispatchSeconds,
        payload,
      });
      dispatchHash = canonicalHash(dispatch);
      if (!await this.journal.claimDispatch({
        orderId: order.orderId,
        nonce,
        dispatchHash,
        requestHash: canonicalHash(request),
        dispatch,
        request,
      })) throw new Error("Dispatch claim changed concurrently");
    }
    if (order.state === "RELEASE_FINAL") {
      order = await this.store.transition(
        order,
        "DISPATCH_STARTED",
        "dispatch_invocation_persisted",
      );
    } else if (
      order.state !== "DISPATCH_STARTED" &&
      order.state !== "DISPATCH_AMBIGUOUS"
    ) {
      throw new Error(
        `Order ${order.orderId} is not dispatchable from ${order.state}`,
      );
    }
    if (!mayInvokeProvider) {
      try {
        const status = await this.queryProviderDispatchStatus(
          listing,
          order.orderId,
          dispatchHash,
        );
        return await this.applyDispatchResponse(order, listing, dispatchHash, status.value, status.reusedAnswerAllowed);
      } catch (error) {
        // A provider holding no record of an ambiguous dispatch whose envelope
        // can no longer be accepted never accepted it. Retry it with a fresh
        // envelope, as after a refusal; the provider keeps at most one task per
        // order. Before expiry an in-flight request could still land, so it
        // stays ambiguous (2026-10-12: an edge fault kept two paid sandbox
        // orders from the provider, and recovery would have polled for 30 days).
        if (
          error instanceof ProviderDispatchUnknown && order.state === "DISPATCH_AMBIGUOUS" &&
          Date.now() >= (dispatch.payload.validBefore + DISPATCH_EXPIRY_GRACE_SECONDS) * 1_000
        ) {
          try {
            await this.journal.recordDispatchRefusal(order.orderId, dispatchHash, error.status, error.reason);
          } catch { /* A concurrent change keeps the order ambiguous for the next visit. */ }
          return order;
        }
        return order.state === "DISPATCH_STARTED"
          ? this.store.transition(
              order,
              "DISPATCH_AMBIGUOUS",
              "provider_dispatch_outcome_unknown",
            )
          : order;
      }
    }
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      Math.min(
        this.railConfig.dispatchTimeoutMs,
        listing.providerControlProfile.payload.timeoutMs,
      ),
    );
    try {
      const response = await this.providerFetch(
        listing,
        listing.providerControlProfile.payload.dispatchUrl,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            dispatch,
            quote: order.quote,
            request: effectiveRequest,
            evidenceBundle: wireEvidenceBundle,
          }),
          signal: controller.signal,
          redirect: "error",
        },
      );
      // A structured refusal is a definite response. Retain its status and
      // reason and retry with a new signed envelope; never status-poll it.
      const body = await readBoundedJsonResponse(
        response,
        listing.providerControlProfile.payload.maxResponseBytes,
      );
      if (!response.ok) {
        if (response.status >= 400 && response.status < 600 && body &&
            typeof body === "object" && !Array.isArray(body) &&
            "error" in body && body.error !== null && body.error !== undefined) {
          await this.journal.recordDispatchRefusal(order.orderId, dispatchHash, response.status, body.error);
          return order;
        }
        throw new Error("provider_dispatch_response_unknown");
      }
      return await this.applyDispatchResponse(order, listing, dispatchHash, body);
    } catch {
      return order.state === "DISPATCH_STARTED"
        ? this.store.transition(
            order,
            "DISPATCH_AMBIGUOUS",
            "provider_dispatch_response_unknown",
          )
        : order;
    } finally {
      clearTimeout(timeout);
    }
  }

  async reconcile(
    order: StandardOrderRecord,
    listing: StandardListing,
    dispatchHash: Hex,
  ): Promise<StandardOrderRecord> {
    const status = await this.queryProviderDispatchStatus(listing, order.orderId, dispatchHash);
    return this.applyDispatchResponse(order, listing, dispatchHash, status.value, status.reusedAnswerAllowed);
  }

  private async signStatusQuery(
    listing: StandardListing,
    orderId: string,
    dispatchHash: Hex,
    lifetimeSeconds: number,
  ): Promise<SignedEnvelope<DispatchStatusQueryV1>> {
    const now = Math.floor(Date.now() / 1_000);
    const validBefore = now + lifetimeSeconds;
    return signEnvelope<DispatchStatusQueryV1>({
      artifactType: "DispatchStatusQueryV1",
      environment: this.railConfig.environment,
      chainId: this.appConfig.chainId,
      audience: listing.providerControlProfile.payload.providerAudience,
      signerKeyId: "gateway-dispatch",
      account: this.railConfig.signers.artifact("gateway-dispatch").account,
      issuedAt: now,
      validBefore,
      payload: { orderId, dispatchHash, issuedAt: now, validBefore },
    });
  }

  /**
   * The question for this read. A provider that accepts long-lived questions
   * (status reuse v1) gets one per order, signed once and sent again until it
   * nears expiry; any other provider gets a fresh 60-second question.
   */
  private async statusQuery(
    listing: StandardListing,
    orderId: string,
    dispatchHash: Hex,
    fresh: boolean,
  ): Promise<{ query: SignedEnvelope<DispatchStatusQueryV1>; longLived: boolean }> {
    const audience = listing.providerControlProfile.payload.providerAudience;
    if (fresh || !this.statusReuse.supports(audience)) {
      return {
        query: await this.signStatusQuery(listing, orderId, dispatchHash, FRESH_STATUS_QUERY_SECONDS),
        longLived: false,
      };
    }
    const now = Math.floor(Date.now() / 1_000);
    const stored = this.statusReuse.reusable(audience, orderId, dispatchHash, now);
    if (stored) return { query: stored, longLived: true };
    const query = await this.signStatusQuery(listing, orderId, dispatchHash, REUSABLE_STATUS_QUERY_SECONDS);
    this.statusReuse.remember(audience, orderId, dispatchHash, query);
    return { query, longLived: true };
  }

  private async queryProviderDispatchStatus(
    listing: StandardListing,
    orderId: string,
    dispatchHash: Hex,
    fresh = false,
  ): Promise<DispatchStatusRead> {
    const audience = listing.providerControlProfile.payload.providerAudience;
    const { query, longLived } = await this.statusQuery(listing, orderId, dispatchHash, fresh);
    const response = await this.providerFetch(
      listing,
      listing.providerControlProfile.payload.dispatchStatusUrl,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query }),
        redirect: "error",
        signal: AbortSignal.timeout(Math.min(
          this.railConfig.dispatchTimeoutMs,
          listing.providerControlProfile.payload.timeoutMs,
        )),
      },
    ).catch((error: unknown) => { throw new ProviderDispatchStatusUnavailable(error); });
    if (!response.ok) {
      // Only the provider's own 404 saying it holds no claim for this dispatch
      // (reason outcome_policy) means it never accepted it. It answers the same
      // 404 for a bad signature, clock skew and its own internal errors
      // (validator): those, an edge page, another status or a malformed body
      // leave the dispatch unknown, so a passing provider fault never drops a
      // claim it accepted.
      let noClaim: unknown = null;
      if (response.status === 404) {
        const body = await readBoundedJsonResponse(
          response,
          listing.providerControlProfile.payload.maxResponseBytes,
        ).catch(() => null);
        if (body && typeof body === "object" && !Array.isArray(body) &&
            "error" in body && body.error !== null && body.error !== undefined &&
            (body as { reason?: unknown }).reason === "outcome_policy") {
          noClaim = body;
        }
      } else {
        await discardResponseBody(response);
      }
      if (noClaim) {
        const { error, reason } = noClaim as { error: unknown; reason?: unknown };
        throw new ProviderDispatchUnknown(404, { source: "dispatch_status", error, reason: reason ?? null });
      }
      // A refused long-lived question may be the question's fault (a provider
      // rolled back to 120-second questions) or the provider's own (its
      // internal errors share the 404): ask again at once, once, with a
      // fresh question. An accepted fresh question shows the long-lived one
      // was refused for itself, so it is signed anew next time; that answer's
      // header then says whether the provider still reuses. A fresh question
      // refused too leaves the question and the provider's reuse as they were.
      if (longLived && response.status >= 400 && response.status < 500 &&
          response.status !== 409 && response.status !== 429) {
        const answer = await this.queryProviderDispatchStatus(listing, orderId, dispatchHash, true);
        this.statusReuse.drop(audience, orderId, dispatchHash);
        return answer;
      }
      if (response.status === 409) throw new Error("PROVIDER_DISPATCH_STATUS_UNAVAILABLE");
      throw new ProviderDispatchStatusUnavailable();
    }
    const header = response.headers.get(STATUS_REUSE_HEADER);
    const value = await readBoundedJsonResponse(
      response,
      listing.providerControlProfile.payload.maxResponseBytes,
    ).catch((error: unknown) => { throw new ProviderDispatchStatusUnavailable(error); });
    this.statusReuse.learn(audience, header);
    return { value, reusedAnswerAllowed: longLived && header?.trim() === "1" };
  }

  /**
   * The provider's authenticated claim on one of this order's envelopes, read
   * without resolving a claim or changing the order; null only when the
   * provider itself answers that it holds no claim for that envelope.
   */
  async heldDispatch(orderId: string, listing: StandardListing, dispatchHash: Hex):
    Promise<{ taskId: string; state: string } | null> {
    let value: unknown;
    try {
      value = (await this.queryProviderDispatchStatus(listing, orderId, dispatchHash)).value;
    } catch (error) {
      if (error instanceof ProviderDispatchUnknown) return null;
      throw error;
    }
    const { body } = await this.validateDispatchResponse(listing, dispatchHash, value);
    return { taskId: body.taskId, state: String(body.state) };
  }

  /** Read and authenticate status without resolving a claim or changing an order. */
  async statusForRevival(
    order: Pick<StandardOrderRecord, "orderId" | "providerTaskId">,
    listing: StandardListing,
    dispatchHash: Hex,
  ): Promise<string> {
    const { value } = await this.queryProviderDispatchStatus(listing, order.orderId, dispatchHash);
    const { body } = await this.validateDispatchResponse(listing, dispatchHash, value);
    if (!order.providerTaskId || body.taskId !== order.providerTaskId) {
      throw new Error("provider_dispatch_task_binding_invalid");
    }
    return String(body.state);
  }

  private async validateDispatchResponse(
    listing: StandardListing,
    dispatchHash: Hex,
    value: unknown,
  ) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("provider_dispatch_response_malformed");
    }
    const body = value as {
      taskId?: unknown;
      dispatchHash?: unknown;
      signature?: unknown;
      state?: unknown;
      operations?: unknown;
      terminalAttestation?: {
        payload?: Record<string, unknown>;
        signature?: unknown;
      };
    };
    const terminal = ["completed", "failed", "canceled"].includes(
      String(body.state),
    );
    assertExactKeys(
      body,
      terminal
        ? ["taskId", "dispatchHash", "signature", "state", "operations", "terminalAttestation"]
        : ["taskId", "dispatchHash", "signature", "state", "operations"],
      "provider dispatch response",
    );
    if (
      typeof body.taskId !== "string" || body.taskId.length === 0 ||
      body.taskId.length > 128 || body.dispatchHash !== dispatchHash ||
      typeof body.signature !== "string" ||
      ![
        "dispatching",
        "submitted",
        "working",
        "input-required",
        "completed",
        "failed",
        "canceled",
      ].includes(String(body.state))
    ) throw new Error("provider_dispatch_response_malformed");
    const responseHash = canonicalHash({
      taskId: body.taskId,
      dispatchHash,
      state: body.state,
      operations: operationsSchema.parse(body.operations),
    });
    const signer = await recoverMessageAddress({
      message: { raw: responseHash },
      signature: body.signature as Hex,
    });
    // After a provider authority switch the provider signs old versions'
    // orders with its new agent wallet (providerAuthority.ts).
    if (!await providerSignatureAccepted({
      signer,
      committedKey: listing.commitment.payload.providerAuthorityKey,
      providerAgentId: listing.commitment.payload.providerAgentId,
      wallets: this.providerWallets,
    })) throw new Error("provider_dispatch_response_signature_invalid");
    return { body: { ...body, taskId: body.taskId }, responseHash, terminal };
  }

  private async terminalEvidence(
    listing: StandardListing, dispatchHash: Hex,
    body: { taskId: string; state?: unknown; terminalAttestation?: { payload?: Record<string, unknown>; signature?: unknown } },
  ) {
    const attestation = body.terminalAttestation;
    if (!attestation?.payload || typeof attestation.signature !== "string") {
      throw new Error("provider_terminal_attestation_missing");
    }
    assertExactKeys(
      attestation,
      ["payload", "signature"],
      "provider terminal attestation",
    );
    assertExactKeys(
      attestation.payload,
      ["taskId", "dispatchHash", "state", "resultHash", "completedAt"],
      "provider terminal attestation payload",
    );
    const completedAt = attestation.payload.completedAt;
    if (
      typeof completedAt !== "number" || !Number.isSafeInteger(completedAt) ||
      completedAt <= 0 || completedAt > Math.floor(Date.now() / 1_000) + 30 ||
      typeof attestation.payload.resultHash !== "string" ||
      !/^0x[0-9a-fA-F]{64}$/.test(attestation.payload.resultHash)
    ) throw new Error("provider_terminal_attestation_time_invalid");
    const terminalSigner = await recoverMessageAddress({
      message: { raw: canonicalHash(attestation.payload) },
      signature: attestation.signature as Hex,
    });
    if (
      attestation.payload.taskId !== body.taskId ||
      attestation.payload.dispatchHash !== dispatchHash ||
      attestation.payload.state !== body.state ||
      !await providerSignatureAccepted({
        signer: terminalSigner,
        committedKey: listing.commitment.payload.providerTerminalAttestationKey,
        providerAgentId: listing.commitment.payload.providerAgentId,
        wallets: this.providerWallets,
      })
    ) throw new Error("provider_terminal_attestation_invalid");
    return { payload: attestation.payload, signature: attestation.signature };
  }

  private async applyDispatchResponse(
    initial: StandardOrderRecord,
    listing: StandardListing,
    dispatchHash: Hex,
    value: unknown,
    reusedAnswerAllowed = false,
  ): Promise<StandardOrderRecord> {
    const { body, responseHash, terminal } = await this.validateDispatchResponse(listing, dispatchHash, value);
    if (initial.providerTaskId && initial.providerTaskId !== body.taskId) {
      throw new Error("provider_dispatch_task_binding_invalid");
    }
    const evidence = terminal ? await this.terminalEvidence(listing, dispatchHash, body) : null;
    const observation: "stored" | "ignored" | undefined =
      await this.store.persistOperations(initial.orderId, body.operations, evidence, { reusedAnswerAllowed });
    // An answer observed before the stored one is no newer than the state the
    // gateway already applied: it moves no order between DISPATCHED and
    // INPUT_REQUIRED. Status reuse lifts the age limit that used to bound
    // such a replay.
    const current = observation !== "ignored";
    await this.journal.resolveDispatch(initial.orderId, body.taskId, responseHash, dispatchHash);
    let order = initial;
    if (["DISPATCH_STARTED", "DISPATCH_AMBIGUOUS"].includes(order.state)) {
      order = await this.store.transition(
        order,
        "DISPATCHED",
        "provider_dispatch_accepted",
        { providerTaskId: body.taskId },
      );
    } else if (order.providerTaskId !== body.taskId) {
      throw new Error("provider_dispatch_task_binding_invalid");
    }
    if (body.state === "input-required" && order.state === "DISPATCHED") {
      if (current) order = await this.store.transition(
        order,
        "INPUT_REQUIRED",
        "provider_pre_execute_hold",
      );
    } else if (
      ["dispatching", "submitted", "working"].includes(String(body.state)) &&
      order.state === "INPUT_REQUIRED"
    ) {
      if (current) order = await this.store.transition(
        order,
        "DISPATCHED",
        "provider_input_accepted",
      );
    } else if (terminal) {
      if (["DISPATCHED", "INPUT_REQUIRED"].includes(order.state)) {
        order = await this.store.transition(
          order,
          body.state === "completed" ? "FULFILLED" : "PROVIDER_FAILED",
          body.state === "completed"
            ? "provider_terminal_completed"
            : "provider_terminal_failed",
        );
      }
    }
    return order;
  }
}
