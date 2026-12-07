import type { Pool } from "../db/pool.js";
import type { Hex } from "../types.js";
import { canonicalHash } from "./canonical.js";
import { operationsSchema, type OrderOperations } from "./operationsSchema.js";

export interface TerminalEvidence {
  payload: Record<string, unknown>;
  signature: string;
}
export interface StoredOperations {
  operations: OrderOperations;
  accumulatedWaitSeconds: number;
  originalTerminal: TerminalEvidence | null;
  /** When the gateway last stored a verified answer for the order (epoch seconds). */
  verifiedAt: number;
}
export interface ObserveOptions {
  /**
   * The answer came from a provider with status reuse for a long-lived
   * question, so it may repeat an answer signed earlier: its observation may
   * be of any age (never in the future). Every other answer is observed afresh.
   */
  reusedAnswerAllowed?: boolean;
}
/** A provider observation as stored, against which the next one is judged. */
export interface StoredObservation {
  revision: number;
  observedAt: number;
  /** Hash of the observation without observedAt: the content its revision names. */
  projectionHash: Hex;
  waitSeconds: number;
  originalTerminal: TerminalEvidence | null;
}
export interface ObservedOperations {
  operations: OrderOperations;
  projectionHash: Hex;
}

function withoutReply(support: NonNullable<OrderOperations["support"]>) {
  const { lastReply: _reply, ...kept } = support;
  return kept;
}

function terminalIdentity(value: TerminalEvidence) {
  const { taskId, state, completedAt, resultHash } = value.payload;
  return { taskId, state, completedAt, resultHash };
}

export async function loadOperations(pool: Pool, orderId: string): Promise<StoredOperations | null> {
  const result = await pool.query<{
    safe_projection: OrderOperations; wait_seconds: string; original_terminal: TerminalEvidence | null; verified_at: string;
  }>(
    `SELECT safe_projection,wait_seconds,original_terminal,floor(extract(epoch FROM refreshed_at))::text AS verified_at
       FROM standard_order_operations WHERE order_id=$1`, [orderId],
  );
  const row = result.rows[0];
  return row ? { operations: operationsSchema.parse(row.safe_projection), accumulatedWaitSeconds: Number(row.wait_seconds),
    originalTerminal: row.original_terminal, verifiedAt: Number(row.verified_at) } : null;
}

/**
 * A provider's signed operations, parsed and fresh at `now`: observed at most
 * 300 seconds before it and at most 30 seconds after it. A repeated answer
 * under status reuse may be older, never later.
 */
export function observeOperations(
  input: unknown, now = Math.floor(Date.now() / 1_000), options: ObserveOptions = {},
): ObservedOperations {
  const operations = operationsSchema.parse(input);
  if (operations.observedAt > now + 30 ||
      (!options.reusedAnswerAllowed && operations.observedAt < now - 300)) {
    throw new Error("provider_operations_observation_stale");
  }
  const { observedAt: _observedAt, ...semantic } = operations;
  return { operations, projectionHash: canonicalHash(semantic) };
}

/**
 * The observation kept once `observed` arrives with its terminal evidence, or
 * null when it is older than the stored one and changes nothing. Throws when
 * the provider equivocates on a revision or an original terminal, binds a
 * recovery to another terminal, or turns its wait clock back.
 */
export function nextObservation(
  stored: StoredObservation | null, observed: ObservedOperations, terminal: TerminalEvidence | null,
): StoredObservation | null {
  const { operations, projectionHash } = observed;
  // One revision names exactly one projection; a different body under a
  // stored revision is provider equivocation, never a benign race.
  if (stored && operations.revision === stored.revision && projectionHash !== stored.projectionHash) {
    throw new Error("provider_operations_revision_conflict");
  }
  if (stored?.originalTerminal && terminal &&
      canonicalHash(terminalIdentity(stored.originalTerminal)) !== canonicalHash(terminalIdentity(terminal))) {
    throw new Error("provider_original_terminal_changed");
  }
  // Concurrent reads of the same order can arrive out of order. An older
  // observation is valid signed evidence, but it never replaces a newer one.
  if (stored && (operations.revision < stored.revision || operations.observedAt < stored.observedAt)) {
    return null;
  }
  const original = stored?.originalTerminal ?? terminal;
  const recovery = operations.recovery;
  if (recovery && (!original || original.payload.state !== "failed" ||
      recovery.originalTerminal.resultHash !== original.payload.resultHash ||
      recovery.originalTerminal.completedAt !== original.payload.completedAt ||
      (recovery.state === "completed" && (!recovery.completedAt || !recovery.resultHash)))) {
    throw new Error("provider_recovery_terminal_binding_invalid");
  }
  if (stored && operations.fulfillment &&
      operations.fulfillment.accumulatedWaitSeconds < stored.waitSeconds) {
    throw new Error("provider_wait_clock_regressed");
  }
  return {
    revision: operations.revision,
    observedAt: operations.observedAt,
    projectionHash,
    waitSeconds: Math.max(stored?.waitSeconds ?? 0, operations.fulfillment?.accumulatedWaitSeconds ?? 0),
    originalTerminal: original,
  };
}

/**
 * Called only after outer signature, task binding and terminal signature
 * verification. "ignored" means the observation is older than the stored one
 * and changed nothing, so the answer's own state is no newer than what the
 * gateway already applied.
 */
export async function persistOperations(
  pool: Pool, orderId: string, input: unknown, terminal: TerminalEvidence | null, options: ObserveOptions = {},
): Promise<"stored" | "ignored"> {
  const observed = observeOperations(input, Math.floor(Date.now() / 1_000), options);
  const { operations } = observed;
  // DNS names/values and operator replies are transient buyer content, never
  // retained in this table; the stored projection stays readable by the
  // previous runtime, which knows no reply.
  const safe = { ...operations, fulfillment: operations.fulfillment
    ? { ...operations.fulfillment, missingRecords: [] } : null,
  support: operations.support ? withoutReply(operations.support) : null };
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT order_id FROM standard_orders WHERE order_id=$1 FOR UPDATE", [orderId]);
    const previous = await client.query<{
      revision: string; observed_at: string; projection_hash: Buffer;
      safe_projection: OrderOperations; wait_seconds: string; original_terminal: TerminalEvidence | null;
    }>("SELECT * FROM standard_order_operations WHERE order_id=$1 FOR UPDATE", [orderId]);
    const old = previous.rows[0];
    const next = nextObservation(old ? {
      revision: Number(old.revision),
      observedAt: Number(old.observed_at),
      projectionHash: `0x${old.projection_hash.toString("hex")}`,
      waitSeconds: Number(old.wait_seconds),
      originalTerminal: old.original_terminal,
    } : null, observed, terminal);
    if (!next) {
      // A repeated answer under status reuse may predate a newer stamp of the
      // same content stored from another read; it still proves the provider
      // answered now, which the waiting clock's liveness check counts.
      if (options.reusedAnswerAllowed && old && Number(old.revision) === operations.revision &&
          `0x${old.projection_hash.toString("hex")}` === observed.projectionHash) {
        await client.query("UPDATE standard_order_operations SET refreshed_at=now() WHERE order_id=$1", [orderId]);
      }
      await client.query("COMMIT");
      return "ignored";
    }
    await client.query(
      `INSERT INTO standard_order_operations(order_id,revision,observed_at,projection_hash,safe_projection,original_terminal,wait_seconds)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (order_id) DO UPDATE SET
       revision=EXCLUDED.revision,observed_at=EXCLUDED.observed_at,projection_hash=EXCLUDED.projection_hash,
       safe_projection=EXCLUDED.safe_projection,original_terminal=COALESCE(standard_order_operations.original_terminal,EXCLUDED.original_terminal),
       wait_seconds=greatest(standard_order_operations.wait_seconds,EXCLUDED.wait_seconds),refreshed_at=now()`,
      [orderId, next.revision, next.observedAt, Buffer.from(next.projectionHash.slice(2), "hex"), safe,
        next.originalTerminal, next.waitSeconds],
    );
    await client.query("COMMIT");
    return "stored";
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

/**
 * Whether the provider says the order is waiting, and whether that wait is
 * still evidenced: its next check is not more than 300 seconds overdue and the
 * gateway verified an answer in the last 600 seconds. `verifiedAt` is when the
 * gateway last stored a verified answer; under status reuse a repeated answer
 * keeps its earlier observedAt, so the later of the two counts.
 */
export function fulfillmentClock(operations: OrderOperations | null, admitted: boolean,
  now = Math.floor(Date.now() / 1_000), retainedWaitSeconds = 0, verifiedAt = 0) {
  const fulfillment = admitted ? operations?.fulfillment : null;
  const waiting = fulfillment?.phase === "dns_pending" || fulfillment?.phase === "waiting_capacity";
  const heardAt = Math.max(operations?.observedAt ?? 0, verifiedAt);
  return {
    waiting,
    stale: waiting && (!fulfillment.nextCheckAt || now > fulfillment.nextCheckAt + 300 || now > heardAt + 600),
    excludedSeconds: Math.max(fulfillment?.accumulatedWaitSeconds ?? 0, admitted ? retainedWaitSeconds : 0),
  };
}
