import type { Hex } from "../types.js";

/**
 * The provider's last verified answer to a buyer's status read, kept per
 * order so repeated reads do not each cost a signed lifecycle grant.
 *
 * A status read after dispatch makes the gateway sign a fresh
 * `ProviderLifecycleGrantV1` before it may ask the provider. A buyer agent
 * that polls an open order therefore costs one gateway signature per poll,
 * although the answer rarely changes between two polls. The gateway already
 * learns of every change on its own: its recovery worker asks the provider
 * for the order's status on every batch (status reuse makes that question
 * free) and stores each new operations revision, and every provider state
 * change moves the order's state. So an answer the gateway verified a moment
 * ago is served again while
 *
 * - it was asked with the same request, about the same provider task, and
 *   authorized the same way (the payer's signature or a read capability, which
 *   a provider may answer differently);
 * - the order is still in the state the answer left it in;
 * - the stored operations are still at the answer's revision; and
 * - it is younger than `maxAgeMs`, which bounds what a provider can change
 *   without a new revision or state (documents, shipment tracking).
 *
 * Only the provider's signed body is kept. The gateway's own fields (order
 * state, receipt, confirmation, submission) are read afresh for every answer,
 * and the body's `operations.observedAt` still says when the provider
 * observed it. Entries live in process memory only, are bounded, and are
 * dropped on any other order action; a restart or another replica simply
 * asks the provider once more.
 */
export const STATUS_ANSWER_MAX_AGE_MS = 30_000;
export const STATUS_ANSWER_MAX_ENTRIES = 2_000;

export type StatusReadVia = "payer" | "read-capability";

export interface StatusAnswer {
  providerTaskId: string;
  requestHash: Hex;
  via: StatusReadVia;
  /** The provider's lifecycle body as verified, signature included. */
  response: Record<string, unknown>;
  /** `response.operations.revision`. */
  revision: number;
  /** The order's state once the answer was applied. */
  orderState: string;
  storedAtMs: number;
}

export class StatusAnswerCache {
  private readonly entries = new Map<string, StatusAnswer>();

  constructor(
    private readonly maxAgeMs = STATUS_ANSWER_MAX_AGE_MS,
    private readonly maxEntries = STATUS_ANSWER_MAX_ENTRIES,
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  remember(orderId: string, answer: Omit<StatusAnswer, "storedAtMs">): void {
    this.entries.delete(orderId);
    this.entries.set(orderId, { ...answer, storedAtMs: this.now() });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /**
   * The remembered answer when it was asked the same way and is young enough,
   * before the stored revision is compared (that needs a database read, so it
   * is left to the caller). A stale or mismatched entry is dropped.
   */
  candidate(orderId: string, ask: { providerTaskId: string; requestHash: Hex; via: StatusReadVia; orderState: string }): StatusAnswer | null {
    const entry = this.entries.get(orderId);
    if (!entry) return null;
    const age = this.now() - entry.storedAtMs;
    if (
      age < 0 || age >= this.maxAgeMs ||
      entry.providerTaskId !== ask.providerTaskId ||
      entry.requestHash !== ask.requestHash ||
      entry.via !== ask.via ||
      entry.orderState !== ask.orderState
    ) {
      this.entries.delete(orderId);
      return null;
    }
    return entry;
  }

  forget(orderId: string): void {
    this.entries.delete(orderId);
  }
}

/** The operations revision a verified lifecycle body carries, if any. */
export function answerRevision(response: unknown): number | null {
  const operations = (response as { operations?: { revision?: unknown } } | null)?.operations;
  return typeof operations?.revision === "number" && Number.isSafeInteger(operations.revision)
    ? operations.revision : null;
}
