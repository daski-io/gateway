import type { Pool } from "../db/pool.js";
import type { Hex } from "../types.js";
import type { EvidenceResult, ReleaseEvidenceResult } from "./evidence.js";
import { canonicalHash } from "./canonical.js";
import type { SignedEnvelope, StandardRailDispatchV2 } from "./types.js";
import { parseStandardRailDispatchV2 } from "./wireContracts.js";

const bytes = (value: Hex): Buffer => Buffer.from(value.slice(2), "hex");

interface EvidenceRow {
  transaction_hash: Hex;
  block_number: string;
  block_hash: Hex;
  transaction_index: number;
  log_index: number;
  evidence_hash: Buffer;
  canonical_evidence: Record<string, unknown>;
  source_fingerprints: string[];
}
const EVIDENCE_COLUMNS = `transaction_hash,block_number::text,block_hash,transaction_index,log_index,
              evidence_hash,canonical_evidence,source_fingerprints`;

/** A recorded proof, read back only while its content still has its hash. */
function evidenceFromRow(row: EvidenceRow, kind: "deposit" | "release"): EvidenceResult | ReleaseEvidenceResult {
  const evidenceHash = `0x${row.evidence_hash.toString("hex")}` as Hex;
  if (canonicalHash(row.canonical_evidence) !== evidenceHash) {
    throw new Error(`Persisted ${kind} evidence hash is invalid`);
  }
  const base: EvidenceResult = {
    transactionHash: row.transaction_hash,
    blockNumber: BigInt(row.block_number),
    blockHash: row.block_hash,
    transactionIndex: row.transaction_index,
    logIndex: row.log_index,
    evidenceHash,
    canonicalEvidence: row.canonical_evidence,
    sources: row.source_fingerprints,
  };
  if (kind === "deposit") return base;
  const observations = row.canonical_evidence.observations;
  if (!Array.isArray(observations) || observations.length === 0) {
    throw new Error("Persisted release evidence has no observations");
  }
  const allocations = observations.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("Persisted release evidence observation is invalid");
    }
    const allocation = (entry as Record<string, unknown>).allocation;
    if (!allocation || typeof allocation !== "object" || Array.isArray(allocation)) {
      throw new Error("Persisted release allocation is invalid");
    }
    return allocation as Record<string, unknown>;
  });
  const values = allocations.map((allocation) => ({
    providerNetAmount: String(allocation.providerNetAmount),
    daskiCommissionAmount: String(allocation.daskiCommissionAmount),
    releaseSequence: String(allocation.releaseSequence),
  }));
  if (
    values.some((value) =>
      !/^[1-9][0-9]*$/.test(value.providerNetAmount) ||
      !/^[1-9][0-9]*$/.test(value.daskiCommissionAmount) ||
      !/^[1-9][0-9]*$/.test(value.releaseSequence)
    ) || new Set(values.map((value) => canonicalHash(value))).size !== 1
  ) throw new Error("Persisted release allocations disagree");
  return {
    ...base,
    providerNetAmount: BigInt(values[0]!.providerNetAmount),
    daskiCommissionAmount: BigInt(values[0]!.daskiCommissionAmount),
    releaseSequence: BigInt(values[0]!.releaseSequence),
  };
}

export class StandardRailJournal {
  constructor(private readonly pool: Pool) {}

  async markVerifyInvoked(orderId: string): Promise<void> {
    const result = await this.pool.query(
      `UPDATE standard_settlement_attempts SET verify_invoked_at=COALESCE(verify_invoked_at,now())
       WHERE order_id=$1`,
      [orderId],
    );
    if (result.rowCount !== 1) throw new Error("VERIFY_ATTEMPT_MISSING");
  }

  async recordVerify(orderId: string, responseHash: Hex, valid: boolean): Promise<void> {
    const result = await this.pool.query(
      `UPDATE standard_settlement_attempts
          SET verify_response_hash=COALESCE(verify_response_hash,$2),
              terminal_kind=CASE WHEN $3 THEN terminal_kind ELSE 'verify_rejected' END
        WHERE order_id=$1 AND (verify_response_hash IS NULL OR verify_response_hash=$2)`,
      [orderId, bytes(responseHash), valid],
    );
    if (result.rowCount !== 1) throw new Error("VERIFY_RESPONSE_EQUIVOCATION");
  }

  async verifyRecord(orderId: string): Promise<{ valid: boolean } | null> {
    const result = await this.pool.query<{ verify_response_hash: Buffer | null; terminal_kind: string | null }>(
      `SELECT verify_response_hash,terminal_kind FROM standard_settlement_attempts WHERE order_id=$1`,
      [orderId],
    );
    const row = result.rows[0];
    if (!row?.verify_response_hash) return null;
    return { valid: row.terminal_kind !== "verify_rejected" };
  }

  async markSettleInvoked(orderId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE standard_settlement_attempts SET settle_invoked_at=now()
       WHERE order_id=$1 AND settle_invoked_at IS NULL`,
      [orderId],
    );
    if (result.rowCount === 1) return true;
    const existing = await this.pool.query(
      "SELECT 1 FROM standard_settlement_attempts WHERE order_id=$1 AND settle_invoked_at IS NOT NULL",
      [orderId],
    );
    if (existing.rowCount !== 1) throw new Error("SETTLE_ATTEMPT_MISSING");
    return false;
  }

  async recordSettlement(
    orderId: string,
    responseHash: Hex,
    transactionHash: Hex,
  ): Promise<void> {
    const result = await this.pool.query(
      `UPDATE standard_settlement_attempts
          SET settle_response_hash=COALESCE(settle_response_hash,$2),
              settlement_tx_hash=COALESCE(settlement_tx_hash,$3),terminal_kind='confirmed'
        WHERE order_id=$1
          AND (settle_response_hash IS NULL OR settle_response_hash=$2)
          AND (settlement_tx_hash IS NULL OR settlement_tx_hash=$3)`,
      [orderId, bytes(responseHash), transactionHash],
    );
    if (result.rowCount !== 1) throw new Error("SETTLEMENT_RESPONSE_EQUIVOCATION");
  }

  /**
   * Records a proof and returns the one on record, which the order continues
   * with. An order holds one proof per chain event. Proving the event again
   * can word it differently (another endpoint, another gateway version), so a
   * proof already recorded for it is kept and returned: refusing the new one
   * stranded a paid order whose first attempt stopped before its transition.
   * The two must agree on the event's position and the order's share.
   */
  async recordEvidence<T extends EvidenceResult>(
    orderId: string,
    kind: "deposit" | "release",
    result: T,
    chainId: number,
  ): Promise<T> {
    const recorded = await this.recordedEvidence(orderId, kind, result);
    if (recorded) return recorded as T;
    const inserted = await this.pool.query(
      `INSERT INTO standard_chain_evidence (
        evidence_hash,order_id,evidence_kind,chain_id,block_number,block_hash,
        transaction_hash,transaction_index,log_index,source_fingerprints,canonical_evidence)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (evidence_hash) DO UPDATE
         SET evidence_hash=EXCLUDED.evidence_hash
       WHERE standard_chain_evidence.order_id=EXCLUDED.order_id
         AND standard_chain_evidence.evidence_kind=EXCLUDED.evidence_kind
       RETURNING evidence_hash`,
      [
        bytes(result.evidenceHash), orderId, kind, chainId,
        result.blockNumber.toString(), result.blockHash, result.transactionHash,
        result.transactionIndex, result.logIndex,
        JSON.stringify(result.sources), result.canonicalEvidence,
      ],
    );
    if (inserted.rowCount !== 1) throw new Error("CHAIN_EVIDENCE_REPLAYED_ACROSS_ORDERS");
    return result;
  }

  private async recordedEvidence(
    orderId: string,
    kind: "deposit" | "release",
    result: EvidenceResult,
  ): Promise<EvidenceResult | ReleaseEvidenceResult | null> {
    const found = await this.pool.query<EvidenceRow>(
      `SELECT ${EVIDENCE_COLUMNS}
         FROM standard_chain_evidence
        WHERE order_id=$1 AND evidence_kind=$2 AND transaction_hash=$3 AND log_index=$4`,
      [orderId, kind, result.transactionHash, result.logIndex],
    );
    if (!found.rows[0]) return null;
    const recorded = evidenceFromRow(found.rows[0], kind);
    const share = (value: EvidenceResult) => {
      const { providerNetAmount, daskiCommissionAmount, releaseSequence } = value as Partial<ReleaseEvidenceResult>;
      return [providerNetAmount, daskiCommissionAmount, releaseSequence].join(":");
    };
    if (
      recorded.blockNumber !== result.blockNumber ||
      recorded.blockHash.toLowerCase() !== result.blockHash.toLowerCase() ||
      recorded.transactionIndex !== result.transactionIndex ||
      share(recorded) !== share(result)
    ) throw new Error("RECORDED_CHAIN_EVIDENCE_DISAGREES");
    return recorded;
  }

  async loadEvidence(orderId: string, kind: "deposit"): Promise<EvidenceResult>;
  async loadEvidence(orderId: string, kind: "release"): Promise<ReleaseEvidenceResult>;
  async loadEvidence(
    orderId: string,
    kind: "deposit" | "release",
  ): Promise<EvidenceResult | ReleaseEvidenceResult> {
    const result = await this.pool.query<EvidenceRow>(
      `SELECT ${EVIDENCE_COLUMNS}
         FROM standard_chain_evidence WHERE order_id=$1 AND evidence_kind=$2
         ORDER BY observed_at DESC LIMIT 1`,
      [orderId, kind],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`Missing ${kind} evidence for recovery`);
    return evidenceFromRow(row, kind);
  }

  async settlementResponseHash(orderId: string): Promise<Hex> {
    const result = await this.pool.query<{ settle_response_hash: Buffer | null }>(
      "SELECT settle_response_hash FROM standard_settlement_attempts WHERE order_id=$1",
      [orderId],
    );
    const hash = result.rows[0]?.settle_response_hash;
    return hash ? `0x${hash.toString("hex")}` : canonicalHash({ orderId, recovered: true });
  }

  async settlementRecord(orderId: string): Promise<{
    responseHash: Hex;
    transactionHash: Hex;
  } | null> {
    const result = await this.pool.query<{
      settle_response_hash: Buffer | null;
      settlement_tx_hash: Hex | null;
    }>(
      `SELECT settle_response_hash,settlement_tx_hash FROM standard_settlement_attempts
       WHERE order_id=$1`,
      [orderId],
    );
    const row = result.rows[0];
    if (!row?.settle_response_hash || !row.settlement_tx_hash) return null;
    return {
      responseHash: `0x${row.settle_response_hash.toString("hex")}`,
      transactionHash: row.settlement_tx_hash,
    };
  }

  async dispatchRecovery(orderId: string): Promise<{
    claim_id: string; started_at: Date; retry_pending: boolean; next_attempt_at: Date;
  }> {
    const result = await this.pool.query<{
      claim_id: string; started_at: Date; retry_pending: boolean; next_attempt_at: Date;
    }>(
      `INSERT INTO standard_dispatch_recovery (order_id,started_at)
       SELECT $1,min(observed_at) FROM standard_chain_evidence
        WHERE order_id=$1 AND evidence_kind='release' HAVING count(*)>0
       ON CONFLICT (order_id) DO UPDATE SET order_id=EXCLUDED.order_id
       RETURNING *`, [orderId],
    );
    if (!result.rows[0]) throw new Error("DISPATCH_RELEASE_EVIDENCE_MISSING");
    return result.rows[0];
  }

  async recordDispatchRefusal(orderId: string, dispatchHash: Hex, status: number, reason: unknown): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT order_id FROM standard_dispatch_recovery WHERE order_id=$1 FOR UPDATE", [orderId]);
      const recorded = await client.query(
        `INSERT INTO standard_dispatch_refusals
          (order_id,claim_id,dispatch_hash,canonical_dispatch,http_status,reason)
         SELECT c.order_id,r.claim_id,c.dispatch_hash,c.canonical_dispatch,$3,$4
           FROM standard_dispatch_claims c JOIN standard_dispatch_recovery r USING (order_id)
          WHERE c.order_id=$1 AND c.dispatch_hash=$2 AND c.invocation_state='invoked'
            AND c.resolved_at IS NULL AND NOT r.retry_pending`,
        [orderId, bytes(dispatchHash), status, JSON.stringify(reason)],
      );
      if (recorded.rowCount !== 1) throw new Error("DISPATCH_REFUSAL_CONFLICT");
      await client.query(
        `UPDATE standard_dispatch_recovery SET retry_pending=true,refusals=refusals+1,
           next_attempt_at=now()+make_interval(secs => LEAST(60,10*power(2,LEAST(refusals,3)))::int)
         WHERE order_id=$1`, [orderId],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async claimDispatch(args: {
    orderId: string;
    nonce: Hex;
    dispatchHash: Hex;
    requestHash: Hex;
    dispatch: SignedEnvelope<StandardRailDispatchV2, 2>;
    request: unknown;
  }): Promise<boolean> {
    parseStandardRailDispatchV2(args.dispatch);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const recovery = await client.query<{ retry_pending: boolean; due: boolean }>(
        `SELECT retry_pending,next_attempt_at<=now() AS due FROM standard_dispatch_recovery
          WHERE order_id=$1 FOR UPDATE`, [args.orderId],
      );
      if (recovery.rows[0]?.retry_pending) {
        if (!recovery.rows[0].due) { await client.query("ROLLBACK"); return false; }
        await client.query(
          `DELETE FROM standard_dispatch_claims WHERE order_id=$1
            AND invocation_state='invoked' AND resolved_at IS NULL AND provider_task_id IS NULL`, [args.orderId],
        );
      }
      const result = await client.query(
        `INSERT INTO standard_dispatch_claims
          (order_id,dispatch_nonce,dispatch_hash,request_hash,canonical_dispatch,canonical_request,
           invocation_state,invoked_at)
         VALUES ($1,$2,$3,$4,$5,$6,'invoked',now()) ON CONFLICT (order_id) DO NOTHING`,
        [args.orderId, bytes(args.nonce), bytes(args.dispatchHash), bytes(args.requestHash), args.dispatch, args.request],
      );
      if (result.rowCount !== 1) { await client.query("ROLLBACK"); return false; }
      await client.query("UPDATE standard_dispatch_recovery SET retry_pending=false WHERE order_id=$1", [args.orderId]);
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async dispatchClaim(orderId: string): Promise<{
    dispatch: SignedEnvelope<StandardRailDispatchV2, 2>;
    request: unknown;
  } | null> {
    const result = await this.pool.query<{
      canonical_dispatch: unknown;
      canonical_request: unknown;
    }>(
      "SELECT canonical_dispatch,canonical_request FROM standard_dispatch_claims WHERE order_id=$1",
      [orderId],
    );
    const row = result.rows[0];
    return row
      ? { dispatch: parseStandardRailDispatchV2(row.canonical_dispatch), request: row.canonical_request }
      : null;
  }

  async resolveDispatch(orderId: string, taskId: string, responseHash: Hex, dispatchHash: Hex): Promise<void> {
    const result = await this.pool.query(
      `UPDATE standard_dispatch_claims
          SET invocation_state='accepted',provider_task_id=$2,
              response_hash=COALESCE(response_hash,$3),resolved_at=COALESCE(resolved_at,now())
        WHERE order_id=$1 AND dispatch_hash=$4
          AND (invocation_state='invoked' OR (invocation_state='accepted' AND provider_task_id=$2))`,
      [orderId, taskId, bytes(responseHash), bytes(dispatchHash)],
    );
    if (result.rowCount !== 1) throw new Error("DISPATCH_RESOLUTION_CONFLICT");
  }

  async dispatchResolvedAt(orderId: string): Promise<Date | null> {
    const result = await this.pool.query<{ resolved_at: Date | null }>(
      "SELECT resolved_at FROM standard_dispatch_claims WHERE order_id=$1",
      [orderId],
    );
    return result.rows[0]?.resolved_at ?? null;
  }

  async consumeActionNonce(args: {
    payer: Hex;
    nonce: Hex;
    orderId: string;
    action: string;
  }): Promise<void> {
    const result = await this.pool.query(
      `INSERT INTO standard_action_nonces (payer,nonce,order_id,action)
       VALUES ($1,$2,$3,$4) ON CONFLICT (payer,nonce) DO NOTHING`,
      [args.payer, bytes(args.nonce), args.orderId, args.action],
    );
    if (result.rowCount !== 1) throw new Error("ACTION_AUTHORIZATION_REPLAYED");
  }

  async issueActionChallenge(args: {
    orderId: string | null;
    action: string;
    requestHash: Hex;
    absoluteResourceUri: string;
    nonce: Hex;
    issuedAt: number;
    validBefore: number;
    clientKeyHash: Buffer;
    outstandingGlobal: number;
  }): Promise<void> {
    const client = await this.pool.connect();
    try {
      // Read committed under the shared challenge-cap lock, for the same reason
      // as StandardWalletStore.issue: the lock serializes the count and insert,
      // and SERIALIZABLE only added a false conflict between concurrent issuers.
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        "standard:wallet-challenge-cap",
      ]);
      const outstanding = await client.query<{ global_count: string }>(
        `SELECT count(*)::text AS global_count
           FROM (
             SELECT 1 FROM standard_wallet_action_challenges
              WHERE consumed_at IS NULL AND valid_before>now()
             UNION ALL
             SELECT 1 FROM standard_action_challenges
              WHERE consumed_at IS NULL AND valid_before>now()
           ) active`,
      );
      if (
        Number(outstanding.rows[0]?.global_count ?? "0") >= args.outstandingGlobal
      ) throw new Error("ACTION_CHALLENGE_CAPACITY_EXCEEDED");
      await client.query(
        `INSERT INTO standard_action_challenges
          (nonce,client_key_hash,order_id,action,canonical_request_hash,absolute_resource_uri,
           issued_at,valid_before)
         VALUES ($1,$2,$3,$4,$5,$6,to_timestamp($7),to_timestamp($8))`,
        [
          bytes(args.nonce), args.clientKeyHash, args.orderId, args.action, bytes(args.requestHash),
          args.absoluteResourceUri, args.issuedAt, args.validBefore,
        ],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async cleanupExpiredActionAuthorizations(): Promise<void> {
    await this.pool.query(
      `DELETE FROM standard_action_challenges
        WHERE valid_before < now() - interval '5 minutes'
           OR consumed_at < now() - interval '5 minutes'`,
    );
    await this.pool.query(
      `DELETE FROM standard_action_nonces
        WHERE consumed_at < now() - interval '10 minutes'`,
    );
  }

  /**
   * The challenge as a plain read before the signature is verified (spec
   * B2.1): a nonce that is unknown, consumed, or outside its window is
   * refused before any admission or RPC is spent on it.
   */
  async assertActionChallengeOpen(args: {
    orderId: string;
    action: string;
    requestHash: Hex;
    absoluteResourceUri: string;
    nonce: Hex;
    issuedAt: number;
    validBefore: number;
  }): Promise<void> {
    const open = await this.pool.query(
      `SELECT 1 FROM standard_action_challenges
        WHERE nonce=$1 AND order_id=$2 AND action=$3 AND canonical_request_hash=$4
          AND absolute_resource_uri=$5 AND issued_at=to_timestamp($6)
          AND valid_before=to_timestamp($7) AND valid_before>now() AND consumed_at IS NULL`,
      [
        bytes(args.nonce), args.orderId, args.action, bytes(args.requestHash),
        args.absoluteResourceUri, args.issuedAt, args.validBefore,
      ],
    );
    if (open.rowCount !== 1) throw new Error("ACTION_CHALLENGE_INVALID_OR_REPLAYED");
  }

  async consumeActionChallenge(args: {
    orderId: string;
    action: string;
    requestHash: Hex;
    absoluteResourceUri: string;
    nonce: Hex;
    issuedAt: number;
    validBefore: number;
    payerRate?: { scope: string; maximum: number };
  }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const consumed = await client.query(
        `UPDATE standard_action_challenges SET consumed_at=now()
          WHERE nonce=$1 AND order_id=$2 AND action=$3 AND canonical_request_hash=$4
            AND absolute_resource_uri=$5 AND issued_at=to_timestamp($6)
            AND valid_before=to_timestamp($7) AND valid_before>now() AND consumed_at IS NULL`,
        [
          bytes(args.nonce), args.orderId, args.action, bytes(args.requestHash),
          args.absoluteResourceUri, args.issuedAt, args.validBefore,
        ],
      );
      if (consumed.rowCount !== 1) throw new Error("ACTION_CHALLENGE_INVALID_OR_REPLAYED");
      await client.query(
        `INSERT INTO standard_action_nonces(payer,nonce,order_id,action)
         SELECT payer,$2,order_id,$3 FROM standard_orders WHERE order_id=$1`,
        [args.orderId, bytes(args.nonce), args.action],
      );
      if (args.payerRate) {
        const payer = await client.query<{ payer: string }>(
          "SELECT lower(payer) AS payer FROM standard_orders WHERE order_id=$1",
          [args.orderId],
        );
        const wallet = payer.rows[0]?.payer;
        if (!wallet) throw new Error("ACTION_CHALLENGE_INVALID_OR_REPLAYED");
        const bucket = canonicalHash({ scope: args.payerRate.scope, payer: wallet });
        const rate = await client.query<{ request_count: number }>(
          `INSERT INTO rate_limit_buckets(bucket_key,window_started_at,request_count)
           VALUES ($1,now(),1) ON CONFLICT (bucket_key) DO UPDATE SET
             window_started_at=CASE WHEN rate_limit_buckets.window_started_at<=now()-interval '1 minute'
               THEN now() ELSE rate_limit_buckets.window_started_at END,
             request_count=CASE WHEN rate_limit_buckets.window_started_at<=now()-interval '1 minute'
               THEN 1 ELSE rate_limit_buckets.request_count+1 END RETURNING request_count`,
          [`standard-order:${bucket}`],
        );
        if ((rate.rows[0]?.request_count ?? args.payerRate.maximum + 1) > args.payerRate.maximum) {
          throw new Error("ACTION_CHALLENGE_INVALID_OR_REPLAYED");
        }
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

}
