import type { Hex } from "../types.js";

/**
 * The provider's last verified answer to a buyer's status read, kept per
 * order so repeated reads do not each cost a signed lifecycle grant.
 *
 * A status read after dispatch makes the gateway sign a fresh
 * `ProviderLifecycleGrantV1` before it may ask the provider. A buyer agent
 * that polls an open order therefore costs one gateway signature per poll,
 * although the answer rarely changes between two polls. An answer the
 * gateway verified a moment ago is served again while
 *
 * - it was asked with the same request, about the same provider task, and
 *   authorized the same way (the payer's signature or a read capability, which
 *   a provider may answer differently);
 * - the order is still in the state the answer left it in, and its capability
 *   epoch has not moved (a completed input, cancellation or support request
 *   moves it, on any replica);
 * - the stored operations are still at the answer's revision (the recovery
 *   worker stores every new revision its status checks hear of); and
 * - it is younger than `maxAgeMs`. That alone bounds what a provider can
 *   change without a new revision or order state: its `inputRequest`,
 *   `documents`, `salesTax` and `shipment`, and moves such as `submitted` to
 *   `working`.
 *
 * Only the provider's signed body is kept, and only a small one. The
 * gateway's own fields (order state, receipt, confirmation, submission) are
 * read afresh for every answer, and the body's `operations.observedAt` still
 * says when the provider observed it. The body can hold the buyer's own data,
 * so entries live in process memory only, are bounded in number and bytes, and
 * are removed once `maxAgeMs` has passed whether or not they are read again.
 */
export const STATUS_ANSWER_MAX_AGE_MS = 30_000;
export const STATUS_ANSWER_MAX_ENTRIES = 1_000;
/** A larger answer is never kept: the provider is asked again. */
export const STATUS_ANSWER_MAX_BYTES = 32 * 1_024;
export const STATUS_ANSWER_BUDGET_BYTES = 8 * 1_024 * 1_024;

export type StatusReadVia = "payer" | "read-capability";

export interface StatusAsk {
  providerTaskId: string;
  requestHash: Hex;
  via: StatusReadVia;
  orderState: string;
  capabilityEpoch: number;
}

export interface StatusAnswer extends StatusAsk {
  /** The provider's lifecycle body as verified, signature included. */
  response: Record<string, unknown>;
  /** `response.operations.revision`. */
  revision: number;
  storedAtMs: number;
  bytes: number;
}

export interface StatusAnswerCacheOptions {
  maxAgeMs?: number;
  maxEntries?: number;
  maxAnswerBytes?: number;
  budgetBytes?: number;
  now?: () => number;
}

export class StatusAnswerCache {
  // Insertion order is storage order: remember() always re-inserts, so the
  // first entry is the oldest.
  private readonly entries = new Map<string, StatusAnswer>();
  private bytes = 0;
  private sweepTimer: NodeJS.Timeout | null = null;
  private readonly maxAgeMs: number;
  private readonly maxEntries: number;
  private readonly maxAnswerBytes: number;
  private readonly budgetBytes: number;
  private readonly now: () => number;

  constructor(options: StatusAnswerCacheOptions = {}) {
    this.maxAgeMs = options.maxAgeMs ?? STATUS_ANSWER_MAX_AGE_MS;
    this.maxEntries = options.maxEntries ?? STATUS_ANSWER_MAX_ENTRIES;
    this.maxAnswerBytes = options.maxAnswerBytes ?? STATUS_ANSWER_MAX_BYTES;
    this.budgetBytes = options.budgetBytes ?? STATUS_ANSWER_BUDGET_BYTES;
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  get storedBytes(): number {
    return this.bytes;
  }

  /** Keeps the answer; false when it is too large to keep. */
  remember(orderId: string, answer: Omit<StatusAnswer, "storedAtMs" | "bytes">): boolean {
    this.forget(orderId);
    const bytes = Buffer.byteLength(JSON.stringify(answer.response));
    if (bytes > this.maxAnswerBytes) return false;
    this.entries.set(orderId, { ...answer, storedAtMs: this.now(), bytes });
    this.bytes += bytes;
    this.sweep();
    while (this.entries.size > this.maxEntries || this.bytes > this.budgetBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.forget(oldest);
    }
    this.scheduleSweep();
    return this.entries.has(orderId);
  }

  /**
   * The remembered answer when it was asked the same way, the order has not
   * moved, and it is young enough, before the stored revision is compared
   * (that needs a database read, so it is left to the caller). A stale or
   * mismatched entry is dropped.
   */
  candidate(orderId: string, ask: StatusAsk): StatusAnswer | null {
    this.sweep();
    const entry = this.entries.get(orderId);
    if (!entry) return null;
    if (
      !this.fresh(entry, this.now()) ||
      entry.providerTaskId !== ask.providerTaskId ||
      entry.requestHash !== ask.requestHash ||
      entry.via !== ask.via ||
      entry.orderState !== ask.orderState ||
      entry.capabilityEpoch !== ask.capabilityEpoch
    ) {
      this.forget(orderId);
      return null;
    }
    return entry;
  }

  forget(orderId: string): void {
    const entry = this.entries.get(orderId);
    if (!entry) return;
    this.entries.delete(orderId);
    this.bytes -= entry.bytes;
    if (this.entries.size === 0) this.clearSweep();
  }

  /** Drops every entry and stops the timer (the service's stop). */
  close(): void {
    this.entries.clear();
    this.bytes = 0;
    this.clearSweep();
  }

  private fresh(entry: StatusAnswer, now: number): boolean {
    const age = now - entry.storedAtMs;
    return age >= 0 && age < this.maxAgeMs;
  }

  private sweep(): void {
    const now = this.now();
    for (const [orderId, entry] of this.entries) {
      if (this.fresh(entry, now)) break;
      this.forget(orderId);
    }
  }

  // One timer, for the oldest entry's expiry; it never keeps the process alive.
  private scheduleSweep(): void {
    if (this.sweepTimer || this.entries.size === 0) return;
    const oldest = this.entries.values().next().value as StatusAnswer;
    const delay = Math.max(0, oldest.storedAtMs + this.maxAgeMs - this.now());
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = null;
      this.sweep();
      this.scheduleSweep();
    }, delay);
    this.sweepTimer.unref?.();
  }

  private clearSweep(): void {
    if (this.sweepTimer) clearTimeout(this.sweepTimer);
    this.sweepTimer = null;
  }
}

/** The operations revision a verified lifecycle body carries, if any. */
export function answerRevision(response: unknown): number | null {
  const operations = (response as { operations?: { revision?: unknown } } | null)?.operations;
  return typeof operations?.revision === "number" && Number.isSafeInteger(operations.revision)
    ? operations.revision : null;
}
