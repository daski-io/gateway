import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { keccak256, toBytes } from "viem";
import { withAdvisoryLock } from "../db/advisoryLock.js";
import type { Pool } from "../db/pool.js";
import { runTransientTransaction } from "../db/transientTransaction.js";
import type { Hex } from "../types.js";
import { assertTransition, isTerminalState } from "./stateMachine.js";
import type {
  StandardOrderRecord,
  StandardOrderState,
  StandardRailReceiptV2,
} from "./types.js";
import type { SignedEnvelope, StandardListing, StandardRailManifest } from "./types.js";
import { canonicalHash } from "./canonical.js";
import { parseStandardRailReceiptV2 } from "./wireContracts.js";
import { loadOperations, persistOperations, type ObserveOptions, type TerminalEvidence } from "./operationsStore.js";

const bytes = (value: Hex): Buffer => Buffer.from(value.slice(2), "hex");
const hex = (value: Buffer | null): Hex | null =>
  value ? (`0x${value.toString("hex")}` as Hex) : null;
/** A manifest cutover holds the exclusive rail lock only briefly. */
const RAIL_FENCE_WAIT_MS = 10_000;
/** Never-paid drafts are audit noise; paid orders are kept indefinitely. */
const UNPAID_DRAFT_RETENTION = "1 day";
/** The UNIQUE constraint on standard_orders.authorization_key (migration 031). */
const AUTHORIZATION_KEY_CONSTRAINT = "standard_orders_authorization_key_key";

export const RECOVERABLE_ORDER_STATES = [
  "CHALLENGE_ISSUED", "ATTEMPT_OPENED", "VERIFIED", "VERIFY_REJECTED",
  "SETTLE_INVOKED", "FACILITATOR_CONFIRMED", "SETTLEMENT_AMBIGUOUS",
  "SETTLEMENT_FAILED", "EXTERNAL_OR_UNPROVEN_DEPOSIT", "DEPOSIT_FINAL",
  "RELEASE_FINAL", "DISPATCH_STARTED", "DISPATCHED", "DISPATCH_AMBIGUOUS",
  "INPUT_REQUIRED",
] as const satisfies readonly StandardOrderState[];
// Orders holding a claimed or verified authorization, which expires unless
// it settles: recovery drives them first and on its own lane.
export const PRE_SETTLEMENT_ORDER_STATES = ["ATTEMPT_OPENED", "VERIFIED"] as const satisfies readonly StandardOrderState[];
// The settlement lane also carries orders whose settlement the gateway could
// not confirm. Their buyer was told when the outcome is expected
// (PAYMENT_PENDING_RECONCILIATION's `until`), so they must not wait behind a
// main-lane batch busy polling providers for dispatched orders (2026-11-27).
export const SETTLEMENT_LANE_ORDER_STATES = [
  ...PRE_SETTLEMENT_ORDER_STATES, "SETTLE_INVOKED", "SETTLEMENT_AMBIGUOUS",
] as const satisfies readonly StandardOrderState[];

interface OrderRow {
  order_id: string;
  order_key: Buffer;
  order_handle: string;
  handle_hash: Buffer;
  state: StandardOrderState;
  provider_agent_id: string;
  outcome_id: string;
  binding_profile: "stock-fixed-v1" | "recipe-bound-v2";
  listing_manifest_hash: Buffer;
  provider_offer_hash: Buffer;
  canonical_listing: StandardListing;
  quote_hash: Buffer;
  canonical_quote: SignedEnvelope<import("./types.js").QuoteV1>;
  canonical_request_hash: Buffer;
  canonical_request: unknown;
  order_nonce: Buffer;
  intent_id: string;
  authorization_key: Buffer | null;
  payment_payload_hash: Buffer | null;
  payer: Hex | null;
  expected_payer: Hex | null;
  gross_amount: string;
  provider_net_amount: string | null;
  daski_commission_amount: string | null;
  encrypted_payment_payload: Buffer | null;
  settlement_tx_hash: Hex | null;
  deposit_evidence_hash: Buffer | null;
  release_tx_hash: Hex | null;
  release_evidence_hash: Buffer | null;
  provider_task_id: string | null;
  rail_epoch: string;
  capability_epoch: string;
  effective_fulfillment_seconds?: string | null;
  version: string;
  lease_fence: string;
  expires_at: Date;
  created_at: Date;
  updated_at: Date;
}

function record(row: OrderRow): StandardOrderRecord {
  return {
    orderId: row.order_id,
    orderKey: hex(row.order_key)!,
    handleHash: row.handle_hash,
    state: row.state,
    providerAgentId: row.provider_agent_id,
    outcomeId: row.outcome_id,
    bindingProfile: row.binding_profile,
    listingManifestHash: hex(row.listing_manifest_hash)!,
    providerOfferHash: hex(row.provider_offer_hash)!,
    listing: row.canonical_listing,
    quoteHash: hex(row.quote_hash)!,
    quote: row.canonical_quote,
    canonicalRequestHash: hex(row.canonical_request_hash)!,
    canonicalRequest: row.canonical_request,
    orderNonce: hex(row.order_nonce)!,
    intentId: row.intent_id,
    authorizationKey: hex(row.authorization_key),
    paymentPayloadHash: hex(row.payment_payload_hash),
    payer: row.payer,
    expectedPayer: row.expected_payer ?? null,
    grossAmount: row.gross_amount,
    providerNetAmount: row.provider_net_amount,
    daskiCommissionAmount: row.daski_commission_amount,
    encryptedPaymentPayload: row.encrypted_payment_payload,
    settlementTxHash: row.settlement_tx_hash,
    depositEvidenceHash: hex(row.deposit_evidence_hash),
    releaseTxHash: row.release_tx_hash,
    releaseEvidenceHash: hex(row.release_evidence_hash),
    providerTaskId: row.provider_task_id,
    railEpoch: row.rail_epoch,
    capabilityEpoch: Number(row.capability_epoch),
    effectiveFulfillmentSeconds: row.effective_fulfillment_seconds == null
      ? null : Number(row.effective_fulfillment_seconds),
    version: Number(row.version),
    leaseFence: Number(row.lease_fence),
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateDraftInput {
  expectedPayer?: Hex | null;
  providerAgentId: string;
  outcomeId: string;
  bindingProfile: string;
  listingManifestHash: Hex;
  providerOfferHash: Hex;
  listing: StandardListing;
  quoteHash: Hex;
  quote: SignedEnvelope<import("./types.js").QuoteV1>;
  orderNonce: Hex;
  intentId: string;
  canonicalRequestHash: Hex;
  canonicalRequest: unknown;
  grossAmount: string;
  railEpoch: string;
  listingEpoch: string;
  expiresAt: Date;
}

export class StandardRailStore {
  /**
   * `lockPool` carries the connections that hold session advisory locks
   * across settlement work, so a lock holder never competes with its own
   * transitions and journal writes for a client from `pool`.
   */
  constructor(
    private readonly pool: Pool,
    private readonly lockPool: Pool = pool,
  ) {}

  loadOperations(orderId: string) { return loadOperations(this.pool, orderId); }

  async markOperationsPoll(orderId: string) {
    await this.pool.query("UPDATE standard_order_operations SET last_poll_at=now() WHERE order_id=$1", [orderId]);
  }

  persistOperations(orderId: string, operations: unknown, terminal: TerminalEvidence | null, options: ObserveOptions = {}) {
    return persistOperations(this.pool, orderId, operations, terminal, options);
  }

  async loadReceipt(orderId: string): Promise<SignedEnvelope<StandardRailReceiptV2, 2> | null> {
    const result = await this.pool.query<{ canonical_receipt: unknown }>(
      "SELECT canonical_receipt FROM standard_rail_receipts WHERE order_id=$1",
      [orderId],
    );
    const receipt = result.rows[0]?.canonical_receipt;
    return receipt === undefined ? null : parseStandardRailReceiptV2(receipt);
  }

  async persistReceipt(
    orderId: string,
    receipt: SignedEnvelope<StandardRailReceiptV2, 2>,
  ): Promise<SignedEnvelope<StandardRailReceiptV2, 2>> {
    parseStandardRailReceiptV2(receipt);
    const hash = canonicalHash(receipt);
    await this.pool.query(
      `INSERT INTO standard_rail_receipts(order_id,receipt_hash,canonical_receipt)
       VALUES ($1,$2,$3) ON CONFLICT (order_id) DO NOTHING`,
      [orderId, bytes(hash), receipt],
    );
    const stored = await this.loadReceipt(orderId);
    if (!stored) throw new Error("STANDARD_RECEIPT_PERSISTENCE_FAILED");
    return stored;
  }

  async assertActiveRail(railProfileHash: Hex): Promise<void> {
    await this.assertActiveRailWithQuery(this.pool, railProfileHash);
  }

  async withRailFence<T>(args: {
    environment: string;
    chainId: number;
    railProfileHash: Hex;
  }, work: () => Promise<T>): Promise<T> {
    // Shared: many settlement holders coexist; only a manifest cutover takes
    // the exclusive side, so a bounded wait covers the rare contention.
    return withAdvisoryLock(
      this.lockPool,
      `standard-rail:${args.environment}:${args.chainId}`,
      work,
      {
        mode: "shared",
        waitMs: RAIL_FENCE_WAIT_MS,
        prepare: (client) => this.assertActiveRailWithQuery(client, args.railProfileHash),
      },
    );
  }

  private async assertActiveRailWithQuery(
    queryable: Pick<Pool, "query">,
    railProfileHash: Hex,
  ): Promise<void> {
    const result = await queryable.query<{ artifact_hash: Buffer }>(
      `SELECT artifact_hash
         FROM standard_rail_artifacts
        WHERE artifact_type='ActiveRailProfileV1'
        ORDER BY epoch DESC,admitted_at DESC LIMIT 1`,
    );
    const active = result.rows[0]?.artifact_hash;
    if (!active || `0x${active.toString("hex")}`.toLowerCase() !== railProfileHash.toLowerCase()) {
      throw new Error("STANDARD_RAIL_PROFILE_FENCE_LOST");
    }
  }

  /**
   * Whether this listing's settlements wait for an operator. Orders of one
   * listing otherwise settle side by side, each proving its share of the
   * release that covered its deposit. An order on legal hold that claimed an
   * authorization but never proved a release may still have money in the
   * splitter, which any release would pay out with the next order's.
   */
  async listingSettlementFrozen(listingManifestHash: Hex, orderId: string): Promise<boolean> {
    const result = await this.pool.query<{ frozen: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM standard_orders
          WHERE listing_manifest_hash=$1 AND order_id<>$2 AND state='LEGAL_HOLD'
            AND authorization_key IS NOT NULL AND release_evidence_hash IS NULL
       ) AS frozen`,
      [bytes(listingManifestHash), orderId],
    );
    return result.rows[0]?.frozen === true;
  }

  async findByAuthorizationKey(authorizationKey: Hex): Promise<{
    order: StandardOrderRecord;
    handle: string;
  } | null> {
    const result = await this.pool.query<OrderRow>(
      "SELECT * FROM standard_orders WHERE authorization_key=$1",
      [bytes(authorizationKey)],
    );
    return result.rows[0]
      ? { order: record(result.rows[0]), handle: result.rows[0].order_handle }
      : null;
  }

  async findByIntentId(intentId: string): Promise<{
    order: StandardOrderRecord;
    handle: string;
  } | null> {
    const result = await this.pool.query<OrderRow>(
      "SELECT * FROM standard_orders WHERE intent_id=$1",
      [intentId],
    );
    return result.rows[0]
      ? { order: record(result.rows[0]), handle: result.rows[0].order_handle }
      : null;
  }

  async admitManifest(manifest: StandardRailManifest): Promise<void> {
    const rail = manifest.activeRailProfile;
    const artifacts: Array<{
      envelope: SignedEnvelope<unknown, number>;
      epoch: string | null;
      recovery: number | null;
    }> = [
      {
        envelope: manifest.facilitatorProfile,
        epoch: manifest.facilitatorProfile.payload.profileEpoch,
        recovery: manifest.facilitatorProfile.payload.recoveryValidBefore,
      },
      { envelope: manifest.railCapabilityRequirements, epoch: null, recovery: null },
      { envelope: rail, epoch: rail.payload.railEpoch, recovery: rail.payload.recoveryValidBefore },
      { envelope: manifest.chainEvidencePolicy, epoch: null, recovery: null },
      ...manifest.servicingAdmissions.map((envelope) => ({ envelope, epoch: null, recovery: null })),
      ...manifest.actionCatalogs.map((envelope) => ({ envelope, epoch: null, recovery: null })),
      ...manifest.providerControlProfiles.map((envelope) => ({
        envelope: envelope as SignedEnvelope<unknown, number>,
        epoch: null,
        recovery: null,
      })),
    ];
    const client = await this.pool.connect();
    try {
      // Read committed under the rail lock: every admission of these artifact
      // types takes this lock before reading the epoch chain, so the checks are
      // already serialized; SERIALIZABLE fixed the snapshot before the lock was
      // granted (see walletStore.issue).
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `standard-rail:${rail.environment}:${rail.chainId}`,
      ]);
      const previous = await client.query<{ artifact_hash: Buffer; epoch: string }>(
        `SELECT artifact_hash,epoch FROM standard_rail_artifacts
         WHERE artifact_type='ActiveRailProfileV1' AND environment=$1 AND chain_id=$2
         ORDER BY epoch DESC LIMIT 1`,
        [rail.environment, rail.chainId],
      );
      if (previous.rows[0] && BigInt(rail.payload.railEpoch) < BigInt(previous.rows[0].epoch)) {
        throw new Error("ACTIVE_RAIL_EPOCH_ROLLBACK");
      }
      const railHash = canonicalHash(rail);
      if (
        !previous.rows[0] &&
        (rail.payload.priorRailEpoch !== "0" || rail.payload.priorActiveRailProfileHash.toLowerCase() !== `0x${"00".repeat(32)}`)
      ) throw new Error("ACTIVE_RAIL_INITIAL_PREDECESSOR_INVALID");
      if (
        previous.rows[0] && BigInt(rail.payload.railEpoch) === BigInt(previous.rows[0].epoch) &&
        railHash.toLowerCase() !== `0x${previous.rows[0].artifact_hash.toString("hex")}`
      ) throw new Error("ACTIVE_RAIL_EPOCH_EQUIVOCATION");
      if (
        previous.rows[0] && BigInt(rail.payload.railEpoch) > BigInt(previous.rows[0].epoch) &&
        (rail.payload.priorRailEpoch !== previous.rows[0].epoch ||
          rail.payload.priorActiveRailProfileHash.toLowerCase() !== `0x${previous.rows[0].artifact_hash.toString("hex")}`)
      ) throw new Error("ACTIVE_RAIL_EPOCH_CHAIN_BROKEN");
      const profile = manifest.facilitatorProfile;
      const previousProfile = await client.query<{ artifact_hash: Buffer; epoch: string }>(
        `SELECT artifact_hash,epoch FROM standard_rail_artifacts
         WHERE artifact_type='FacilitatorProfileV1' AND environment=$1 AND chain_id=$2
         ORDER BY epoch DESC LIMIT 1`,
        [profile.environment, profile.chainId],
      );
      if (
        previousProfile.rows[0] &&
        BigInt(profile.payload.profileEpoch) < BigInt(previousProfile.rows[0].epoch)
      ) throw new Error("FACILITATOR_PROFILE_EPOCH_ROLLBACK");
      if (
        previousProfile.rows[0] &&
        BigInt(profile.payload.profileEpoch) === BigInt(previousProfile.rows[0].epoch) &&
        canonicalHash(profile).toLowerCase() !== `0x${previousProfile.rows[0].artifact_hash.toString("hex")}`
      ) throw new Error("FACILITATOR_PROFILE_EPOCH_EQUIVOCATION");
      for (const artifact of artifacts) {
        const artifactHash = canonicalHash(artifact.envelope);
        await client.query(
          `INSERT INTO standard_rail_artifacts
            (artifact_hash,artifact_type,schema_version,environment,chain_id,epoch,canonical_json,valid_before,recovery_valid_before)
           VALUES ($1,$2,$3,$4,$5,$6,$7,to_timestamp($8),CASE WHEN $9::bigint IS NULL THEN NULL ELSE to_timestamp($9) END)
           ON CONFLICT (artifact_hash) DO NOTHING`,
          [
            bytes(artifactHash), artifact.envelope.artifactType, artifact.envelope.schemaVersion,
            artifact.envelope.environment, artifact.envelope.chainId, artifact.epoch,
            artifact.envelope, artifact.envelope.validBefore, artifact.recovery,
          ],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async createDraft(input: CreateDraftInput): Promise<{ order: StandardOrderRecord; handle: string }> {
    const client = await this.pool.connect();
    try {
      // The shared draft key serializes admission; READ COMMITTED sees the
      // predecessor's newly committed draft after waiting on the lock.
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `draft:${input.providerAgentId}:${input.outcomeId}:${input.canonicalRequestHash}:${input.listingManifestHash}:${input.providerOfferHash}:${input.railEpoch}:${input.expectedPayer ?? ""}`,
      ]);
      const existing = await client.query<OrderRow>(
        `SELECT * FROM standard_orders
          WHERE provider_agent_id=$1 AND outcome_id=$2
            AND canonical_request_hash=$3 AND state IN ('DRAFT','CHALLENGE_ISSUED')
            AND listing_manifest_hash=$4 AND provider_offer_hash=$5
            AND rail_epoch=$6
            AND expected_payer IS NOT DISTINCT FROM $7::text
            AND expires_at > now() + ($8::text || ' seconds')::interval
          ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [
          input.providerAgentId, input.outcomeId, bytes(input.canonicalRequestHash),
          bytes(input.listingManifestHash), bytes(input.providerOfferHash),
          input.railEpoch,
          input.expectedPayer ?? null, Math.max(input.listing.deadlinePolicy.minimumPaymentWindowSeconds,
            input.listing.quotePolicy?.minimumPaymentWindowSeconds ?? 0),
        ],
      );
      if (existing.rows[0]) {
        await client.query("COMMIT");
        return { order: record(existing.rows[0]), handle: existing.rows[0].order_handle };
      }
      const handle = randomBytes(32).toString("base64url");
      const handleHash = createHash("sha256").update(handle).digest();
      const orderId = `ord_${randomUUID()}`;
      const orderKey = keccak256(toBytes(orderId));
      const inserted = await client.query<OrderRow>(
        `INSERT INTO standard_orders (
          order_id,order_key,order_handle,handle_hash,state,provider_agent_id,outcome_id,binding_profile,
          listing_manifest_hash,provider_offer_hash,canonical_listing,quote_hash,canonical_quote,canonical_request_hash,
          canonical_request,order_nonce,intent_id,gross_amount,rail_epoch,
          listing_epoch,expires_at,expected_payer)
         VALUES ($1,$2,$3,$4,'CHALLENGE_ISSUED',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
         RETURNING *`,
        [
          orderId, bytes(orderKey), handle, handleHash, input.providerAgentId, input.outcomeId,
          input.bindingProfile, bytes(input.listingManifestHash),
          bytes(input.providerOfferHash), input.listing, bytes(input.quoteHash), input.quote,
          bytes(input.canonicalRequestHash), input.canonicalRequest,
          bytes(input.orderNonce), input.intentId, input.grossAmount, input.railEpoch,
          input.listingEpoch, input.expiresAt,
          input.expectedPayer ?? null,
        ],
      );
      await client.query(
        `INSERT INTO standard_order_transitions
          (order_id,from_state,to_state,reason_code,fence)
         VALUES ($1,'DRAFT','CHALLENGE_ISSUED','challenge_issued',0)`,
        [orderId],
      );
      await client.query("COMMIT");
      return { order: record(inserted.rows[0]!), handle };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async findByHandle(handle: string): Promise<StandardOrderRecord | null> {
    const handleHash = createHash("sha256").update(handle).digest();
    const result = await this.pool.query<OrderRow>(
      "SELECT * FROM standard_orders WHERE handle_hash=$1",
      [handleHash],
    );
    return result.rows[0] ? record(result.rows[0]) : null;
  }

  async findById(orderId: string): Promise<StandardOrderRecord | null> {
    const result = await this.pool.query<OrderRow>(
      "SELECT * FROM standard_orders WHERE order_id=$1",
      [orderId],
    );
    return result.rows[0] ? record(result.rows[0]) : null;
  }

  async bumpCapabilityEpoch(orderId: string, db: { query: Pool["query"] } = this.pool): Promise<StandardOrderRecord> {
    const result = await db.query<OrderRow>(
      `UPDATE standard_orders
          SET capability_epoch=capability_epoch+1,updated_at=now()
        WHERE order_id=$1 RETURNING *`,
      [orderId],
    );
    if (!result.rows[0]) throw new Error("ORDER_NOT_FOUND");
    return record(result.rows[0]);
  }

  /**
   * Records a longer fulfillment duration for a dispatched order before its
   * deadline relies on it. Fenced like a transition (version, state and lease
   * fence) and never lowered; it moves neither updated_at nor the dispatch
   * resolution, so the deadline keeps its origin.
   */
  async extendFulfillment(order: StandardOrderRecord, seconds: number): Promise<StandardOrderRecord> {
    if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new Error("Fulfillment duration is invalid");
    const result = await this.pool.query<OrderRow>(
      `UPDATE standard_orders SET effective_fulfillment_seconds=$2,version=version+1
        WHERE order_id=$1 AND version=$3 AND state=$4 AND lease_fence=$5
          AND state IN ('DISPATCHED','INPUT_REQUIRED')
          AND (effective_fulfillment_seconds IS NULL OR effective_fulfillment_seconds<$2)
        RETURNING *`,
      [order.orderId, seconds, order.version, order.state, order.leaseFence],
    );
    if (!result.rows[0]) throw new Error("ORDER_FULFILLMENT_EXTENSION_CONFLICT");
    return record(result.rows[0]);
  }

  /**
   * The next order due for recovery, leased to `workerId`. A claimed or
   * verified authorization expires, so those orders are due after five
   * seconds and come first; `lane: "settlement"` leases only them and the
   * orders whose settlement is unconfirmed, for a worker that never waits
   * behind slower recovery such as dispatch polling.
   */
  async leaseRecoverable(
    workerId: string,
    leaseSeconds: number,
    excludedOrderIds: readonly string[] = [],
    lane: "all" | "settlement" = "all",
  ): Promise<StandardOrderRecord | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const candidate = await client.query<OrderRow>(
        `SELECT * FROM standard_orders
         WHERE (state = ANY($1::text[]) OR ($3::boolean AND state='PROVIDER_FAILED' AND EXISTS (
           SELECT 1 FROM standard_order_operations op WHERE op.order_id=standard_orders.order_id
           AND greatest(op.refreshed_at,op.last_poll_at) < now() - interval '5 minutes'
           AND (op.safe_projection->'support'->>'status'='open' OR
             op.safe_projection->'recovery'->>'state' IN ('queued','pending','running','attention')))))
           AND (lease_until IS NULL OR lease_until < now())
           AND updated_at < now() - CASE
             WHEN state IN ('ATTEMPT_OPENED','VERIFIED') THEN interval '5 seconds'
             WHEN state IN ('RELEASE_FINAL','DISPATCH_STARTED','DISPATCH_AMBIGUOUS') THEN interval '10 seconds'
             ELSE interval '30 seconds' END
           AND NOT (order_id = ANY($2::text[]))
           -- An unconfirmed settlement's visit changes nothing until its
           -- authorization is final, yet reads the chain: whichever lane
           -- visited it last, it waits 30 seconds for the next visit.
           -- (A never-visited order has no check time and is due.) A
           -- rejected, failed or unproven settlement submits nothing: it
           -- only looks for its deposit and checks deadlines against the
           -- clock, and a slower visit acts on a passed deadline later but
           -- never earlier, so it waits the same.
           AND NOT (state IN ('SETTLE_INVOKED','SETTLEMENT_AMBIGUOUS','VERIFY_REJECTED',
               'SETTLEMENT_FAILED','EXTERNAL_OR_UNPROVEN_DEPOSIT')
             AND recovery_checked_at IS NOT NULL
             AND recovery_checked_at > now() - interval '30 seconds')
         ORDER BY (state IN ('ATTEMPT_OPENED','VERIFIED')) DESC, recovery_checked_at ASC NULLS FIRST, updated_at ASC
         LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [lane === "settlement" ? SETTLEMENT_LANE_ORDER_STATES : RECOVERABLE_ORDER_STATES, excludedOrderIds, lane === "all"],
      );
      if (!candidate.rows[0]) {
        await client.query("COMMIT");
        return null;
      }
      // Visiting an order moves it to the back of the rotation, so orders
      // whose polls change nothing cannot hold every batch.
      const leased = await client.query<OrderRow>(
        `UPDATE standard_orders SET lease_owner=$2,
           lease_until=now()+($3::text || ' seconds')::interval,
           lease_fence=lease_fence+1,recovery_checked_at=now()
         WHERE order_id=$1 RETURNING *`,
        [candidate.rows[0].order_id, workerId, leaseSeconds],
      );
      await client.query("COMMIT");
      return record(leased.rows[0]!);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async releaseLease(orderId: string, workerId: string, fence: number): Promise<void> {
    await this.pool.query(
      `UPDATE standard_orders SET lease_owner=NULL,lease_until=NULL
       WHERE order_id=$1 AND lease_owner=$2 AND lease_fence=$3`,
      [orderId, workerId, fence],
    );
  }

  // An in-flight driver (the purchase request) leases the order it is
  // advancing so recovery treats the order as attended while, for example, a
  // finality wait runs past the recovery due time. The fence bump fences out
  // any stale holder exactly as a worker lease does. Null when another
  // driver holds a live lease: that driver owns the order now.
  async leaseOrder(
    orderId: string,
    owner: string,
    leaseSeconds: number,
  ): Promise<StandardOrderRecord | null> {
    const result = await this.pool.query<OrderRow>(
      `UPDATE standard_orders SET lease_owner=$2,
         lease_until=now()+($3::text || ' seconds')::interval,
         lease_fence=lease_fence+1
       WHERE order_id=$1 AND (lease_until IS NULL OR lease_until < now())
       RETURNING *`,
      [orderId, owner, leaseSeconds],
    );
    return result.rows[0] ? record(result.rows[0]) : null;
  }

  // Extends a lease the caller still holds. False means the fence moved on:
  // another driver leased the order and this caller must stop advancing it.
  async renewLease(
    orderId: string,
    owner: string,
    fence: number,
    leaseSeconds: number,
  ): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE standard_orders SET lease_until=now()+($4::text || ' seconds')::interval
       WHERE order_id=$1 AND lease_owner=$2 AND lease_fence=$3 AND lease_until>now()`,
      [orderId, owner, fence, leaseSeconds],
    );
    return result.rowCount === 1;
  }

  async findOpenDraft(
    providerAgentId: string,
    outcomeId: string,
    requestHash: Hex,
    listingManifestHash: Hex,
    providerOfferHash: Hex,
    railEpoch: string,
    expectedPayer: Hex | null = null,
    minimumWindowSeconds = 0,
  ): Promise<{ order: StandardOrderRecord; handle: string } | null> {
    const result = await this.pool.query<OrderRow>(
      `SELECT * FROM standard_orders
        WHERE provider_agent_id=$1 AND outcome_id=$2 AND canonical_request_hash=$3
          AND listing_manifest_hash=$4 AND provider_offer_hash=$5
          AND rail_epoch=$6
          AND expected_payer IS NOT DISTINCT FROM $7::text
          AND state='CHALLENGE_ISSUED' AND expires_at>now()+($8::text || ' seconds')::interval
        ORDER BY created_at DESC LIMIT 1`,
      [
        providerAgentId, outcomeId, bytes(requestHash), bytes(listingManifestHash),
        bytes(providerOfferHash), railEpoch,
        expectedPayer, minimumWindowSeconds,
      ],
    );
    return result.rows[0]
      ? { order: record(result.rows[0]), handle: result.rows[0].order_handle }
      : null;
  }

  /**
   * Claims a validated payment authorization for its CHALLENGE_ISSUED order
   * and opens its settlement attempt, before any facilitator call. Refusals
   * are plain errors named by their message (PAYMENT_AUTHORIZATION_ALREADY_CLAIMED,
   * ORDER_NOT_FOUND, READINESS_PAYER_MISMATCH, ORDER_ADMISSION_CONFLICT,
   * OUTCOME_CAPACITY_EXHAUSTED) or the release fences' SALE_SUSPENDED and
   * CONTRACT_RETIRED; nothing is kept from a refused claim.
   *
   * READ COMMITTED, with every lock taken before the reads that depend on it:
   * the order row lock before its state, the listing's capacity lock before
   * the open-order count, and, in the database's own triggers, the stop-sale
   * lock before the sale controls and the retirement guard row before the
   * retirements. Each statement then reads what committed before its lock
   * was granted. SERIALIZABLE fixed the snapshot at the first statement,
   * before those locks were granted, so a claim that waited behind another
   * claim of the same listing always failed with 40001 (see walletStore.issue),
   * and its predicate locks also failed unrelated purchases. One order per
   * authorization is the unique index's to enforce: a concurrent claim of the
   * same authorization for another order fails it with 23505. The transaction
   * is retried whole on 40001/40P01; it has no external effect to repeat.
   */
  async claimAuthorization(args: {
    orderId: string;
    expectedVersion: number;
    authorizationKey: Hex;
    payer: Hex;
    encryptedPayload: Buffer;
    paymentPayloadHash: Hex;
    facilitatorProfileHash: Hex;
    capacityLimit: number;
  }): Promise<StandardOrderRecord> {
    return runTransientTransaction(this.pool, (client) => this.claimInTransaction(client, args), {
      operation: "standard_rail.claim_authorization",
      isolation: "READ COMMITTED",
    });
  }

  private async claimInTransaction(client: PoolClient, args: {
    orderId: string;
    expectedVersion: number;
    authorizationKey: Hex;
    payer: Hex;
    encryptedPayload: Buffer;
    paymentPayloadHash: Hex;
    facilitatorProfileHash: Hex;
    capacityLimit: number;
  }): Promise<StandardOrderRecord> {
    const conflict = await client.query<{ order_id: string }>(
      "SELECT order_id FROM standard_orders WHERE authorization_key=$1 FOR UPDATE",
      [bytes(args.authorizationKey)],
    );
    if (conflict.rows[0] && conflict.rows[0].order_id !== args.orderId) {
      throw new Error("PAYMENT_AUTHORIZATION_ALREADY_CLAIMED");
    }
    // A concurrent claim of this order waits here, then reads the state the
    // first one committed.
    const target = await client.query<{
      listing_manifest_hash: Buffer; expected_payer: string | null;
      state: StandardOrderState; version: string; open: boolean;
    }>(
      `SELECT listing_manifest_hash,expected_payer,state,version::text AS version,expires_at>now() AS open
         FROM standard_orders WHERE order_id=$1 FOR UPDATE`,
      [args.orderId],
    );
    const order = target.rows[0];
    if (!order) throw new Error("ORDER_NOT_FOUND");
    if (order.expected_payer && order.expected_payer !== args.payer.toLowerCase()) {
      throw new Error("READINESS_PAYER_MISMATCH");
    }
    if (order.state !== "CHALLENGE_ISSUED" || Number(order.version) !== args.expectedVersion || !order.open) {
      throw new Error("ORDER_ADMISSION_CONFLICT");
    }
    const listingHash = order.listing_manifest_hash;
    // Every open reservation of this listing is created under this lock,
    // which is held to commit: the count below sees each one committed before.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `capacity:${listingHash.toString("hex")}`,
    ]);
    const capacity = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM standard_capacity_reservations cr
       JOIN standard_orders o ON o.order_id=cr.order_id
       LEFT JOIN standard_order_operations op ON op.order_id=o.order_id
       WHERE cr.listing_manifest_hash=$1 AND cr.state='open' AND NOT (
         coalesce(o.canonical_listing->>'purchaseReadiness'='payer_dns',false) AND
         coalesce(op.safe_projection->'fulfillment'->>'phase' IN ('dns_pending','waiting_capacity'),false))`,
      [listingHash],
    );
    if (BigInt(capacity.rows[0]?.count ?? "0") >= BigInt(args.capacityLimit)) {
      throw new Error("OUTCOME_CAPACITY_EXHAUSTED");
    }
    await client.query(
      `INSERT INTO standard_capacity_reservations(order_id,listing_manifest_hash,state)
       VALUES ($1,$2,'open') ON CONFLICT (order_id) DO NOTHING`,
      [args.orderId, listingHash],
    );
    let result;
    try {
      result = await client.query<OrderRow>(
        `UPDATE standard_orders SET state='ATTEMPT_OPENED',authorization_key=$1,
           payer=$2,encrypted_payment_payload=$3,payment_payload_hash=$4,version=version+1,updated_at=now()
         WHERE order_id=$5 AND state='CHALLENGE_ISSUED' AND version=$6 AND expires_at>now()
         RETURNING *`,
        [
          bytes(args.authorizationKey), args.payer, args.encryptedPayload,
          bytes(args.paymentPayloadHash), args.orderId, args.expectedVersion,
        ],
      );
    } catch (error) {
      if ((error as { code?: unknown; constraint?: unknown }).code === "23505" &&
          (error as { constraint?: unknown }).constraint === AUTHORIZATION_KEY_CONSTRAINT) {
        throw new Error("PAYMENT_AUTHORIZATION_ALREADY_CLAIMED", { cause: error });
      }
      throw error;
    }
    if (!result.rows[0]) throw new Error("ORDER_ADMISSION_CONFLICT");
    await client.query(
      `INSERT INTO standard_settlement_attempts
        (order_id,attempt_id,facilitator_profile_hash)
       VALUES ($1,$2,$3) ON CONFLICT (order_id) DO NOTHING`,
      [args.orderId, `attempt_${randomUUID()}`, bytes(args.facilitatorProfileHash)],
    );
    await client.query(
      `INSERT INTO standard_order_transitions
        (order_id,from_state,to_state,reason_code,fence)
       VALUES ($1,'CHALLENGE_ISSUED','ATTEMPT_OPENED','authorization_claimed',0)`,
      [args.orderId],
    );
    return record(result.rows[0]);
  }

  async transition(
    order: StandardOrderRecord,
    to: StandardOrderState,
    reason: string,
    changes: Record<string, unknown> = {},
    reputationIntent?: {
      kind: "register" | "confirmation";
      logicalKey: Hex;
      intentHash: Hex;
      canonicalIntent: unknown;
    },
  ): Promise<StandardOrderRecord> {
    assertTransition(order.state, to);
    if (order.state === "PROVIDER_FAILED") throw new Error("OPERATOR_REDISPATCH_REQUIRED");
    const allowed = new Map<string, string>([
      ["settlementTxHash", "settlement_tx_hash"],
      ["depositEvidenceHash", "deposit_evidence_hash"],
      ["releaseTxHash", "release_tx_hash"],
      ["releaseEvidenceHash", "release_evidence_hash"],
      ["providerTaskId", "provider_task_id"],
      ["providerNetAmount", "provider_net_amount"],
      ["daskiCommissionAmount", "daski_commission_amount"],
      ["encryptedPaymentPayload", "encrypted_payment_payload"],
    ]);
    const values: unknown[] = [to];
    // A live lease belongs to the driver performing this transition (the
    // fence the UPDATE checks is the one that lease issued), so it survives
    // the transition and keeps the order attended; an expired lease is
    // cleared. Drivers release their lease explicitly when they stop.
    const sets = [
      "state=$1", "version=version+1", "updated_at=now()",
      "lease_owner=CASE WHEN lease_until>now() THEN lease_owner END",
      "lease_until=CASE WHEN lease_until>now() THEN lease_until END",
    ];
    for (const [key, value] of Object.entries(changes)) {
      const column = allowed.get(key);
      if (!column) throw new Error(`Unsupported order update ${key}`);
      values.push(key.endsWith("EvidenceHash") && typeof value === "string" ? bytes(value as Hex) : value);
      sets.push(`${column}=$${values.length}`);
    }
    values.push(order.orderId, order.version, order.state, order.leaseFence);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<OrderRow>(
        `UPDATE standard_orders SET ${sets.join(",")}
         WHERE order_id=$${values.length - 3} AND version=$${values.length - 2}
           AND state=$${values.length - 1} AND lease_fence=$${values.length} RETURNING *`,
        values,
      );
      if (!result.rows[0]) throw new Error("ORDER_TRANSITION_CONFLICT");
      await client.query(
        `INSERT INTO standard_order_transitions
          (order_id,from_state,to_state,reason_code,fence)
         VALUES ($1,$2,$3,$4,$5)`,
        [order.orderId, order.state, to, reason, result.rows[0].lease_fence],
      );
      if (reputationIntent) {
        await client.query(
          `INSERT INTO standard_reputation_operations
             (order_id,kind,logical_key,intent_hash,canonical_intent,state,next_attempt_at)
           VALUES ($1,$2,$3,$4,$5,'pending',now())
           ON CONFLICT (kind,logical_key) DO NOTHING`,
          [
            order.orderId,
            reputationIntent.kind,
            bytes(reputationIntent.logicalKey),
            bytes(reputationIntent.intentHash),
            reputationIntent.canonicalIntent,
          ],
        );
      }
      if (isTerminalState(to)) {
        await client.query(
          `UPDATE standard_capacity_reservations SET state='released',released_at=now()
           WHERE order_id=$1 AND state='open'`,
          [order.orderId],
        );
      }
      await client.query("COMMIT");
      return record(result.rows[0]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async releaseCapacity(orderId: string): Promise<void> {
    await this.pool.query(
      `UPDATE standard_capacity_reservations SET state='released',released_at=now()
       WHERE order_id=$1 AND state='open'`,
      [orderId],
    );
  }

  /**
   * Deletes expired drafts that never carried a payment authorization. The
   * unauthenticated 402 path persists one order row (request body and
   * listing included) per distinct body, so without retention an anonymous
   * client grows the table at the global challenge budget forever. Rows
   * that any evidence, incident, or reputation table references are never
   * touched; a never-claimed draft has only its transition journal.
   */
  async pruneUnpaidDrafts(limit = 500): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const expired = await client.query<{ order_id: string }>(
        `SELECT order_id FROM standard_orders o
          WHERE state='NOT_SETTLED' AND authorization_key IS NULL
            AND updated_at < now() - $1::interval
            AND NOT EXISTS (SELECT 1 FROM standard_chain_evidence e WHERE e.order_id=o.order_id)
            AND NOT EXISTS (SELECT 1 FROM standard_security_incidents i WHERE i.order_id=o.order_id)
            AND NOT EXISTS (SELECT 1 FROM standard_reputation_operations r WHERE r.order_id=o.order_id)
            AND NOT EXISTS (SELECT 1 FROM standard_confirmation_preparations c WHERE c.order_id=o.order_id)
            AND NOT EXISTS (SELECT 1 FROM standard_confirmation_sponsorships s WHERE s.order_id=o.order_id)
            AND NOT EXISTS (SELECT 1 FROM standard_reputation_confirmations rc WHERE rc.order_id=o.order_id)
          ORDER BY updated_at ASC
          LIMIT $2 FOR UPDATE SKIP LOCKED`,
        [UNPAID_DRAFT_RETENTION, limit],
      );
      const ids = expired.rows.map((row) => row.order_id);
      if (ids.length > 0) {
        for (const table of [
          "standard_order_transitions",
          "standard_action_challenges",
          "standard_action_nonces",
          "standard_capacity_reservations",
          "standard_settlement_attempts",
          "standard_dispatch_claims",
          "standard_rail_receipts",
        ]) {
          await client.query(`DELETE FROM ${table} WHERE order_id = ANY($1::text[])`, [ids]);
        }
        await client.query("DELETE FROM standard_orders WHERE order_id = ANY($1::text[])", [ids]);
      }
      await client.query("COMMIT");
      return ids.length;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
