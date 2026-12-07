import type { Hex } from "viem";
import type { DispatchStatusQueryV1, SignedEnvelope } from "./types.js";

/**
 * Status reuse v1. A provider that answers a dispatch status read with
 * `daski-status-reuse: 1` promises two things:
 *
 * - it accepts a DispatchStatusQueryV1 valid for up to 31 days, so the gateway
 *   signs one status question per order instead of one per read;
 * - while an order is unchanged it may answer a long-lived question with the
 *   answer it signed earlier, so its operations observation can be older than
 *   the 300 seconds a freshly signed answer allows.
 *
 * A provider that does not send the header is read exactly as before: a
 * 60-second question each time and fresh observations only. Questions are kept
 * in process memory; a restart signs once more.
 */
export const STATUS_REUSE_HEADER = "daski-status-reuse";
export const FRESH_STATUS_QUERY_SECONDS = 60;
/** The providers accept up to 31 days; a day of margin covers clock skew. */
export const REUSABLE_STATUS_QUERY_SECONDS = 30 * 24 * 60 * 60;
/** A reused question is replaced once less than this remains. */
export const STATUS_QUERY_RENEWAL_SECONDS = 60 * 60;
const MAX_REUSABLE_STATUS_QUERIES = 10_000;

type StatusQuery = SignedEnvelope<DispatchStatusQueryV1>;

function key(audience: string, orderId: string, dispatchHash: Hex): string {
  return JSON.stringify([audience, orderId, dispatchHash.toLowerCase()]);
}

export class StatusQueryReuse {
  private readonly audiences = new Set<string>();
  private readonly queries = new Map<string, { audience: string; query: StatusQuery }>();

  constructor(private readonly maxQueries = MAX_REUSABLE_STATUS_QUERIES) {}

  /** Whether the provider's latest answer said it accepts long-lived questions. */
  supports(audience: string): boolean {
    return this.audiences.has(audience);
  }

  /** The question to send again, while it has more than the renewal margin left. */
  reusable(audience: string, orderId: string, dispatchHash: Hex, now: number): StatusQuery | null {
    const stored = this.queries.get(key(audience, orderId, dispatchHash));
    if (!stored) return null;
    if (stored.query.validBefore - now > STATUS_QUERY_RENEWAL_SECONDS) return stored.query;
    this.queries.delete(key(audience, orderId, dispatchHash));
    return null;
  }

  remember(audience: string, orderId: string, dispatchHash: Hex, query: StatusQuery): void {
    const id = key(audience, orderId, dispatchHash);
    this.queries.delete(id);
    while (this.queries.size >= this.maxQueries) {
      const oldest = this.queries.keys().next().value;
      if (oldest === undefined) break;
      this.queries.delete(oldest);
    }
    this.queries.set(id, { audience, query });
  }

  /** Records what a 200 status answer said about reuse. */
  learn(audience: string, header: string | null): void {
    if (header?.trim() === "1") this.audiences.add(audience);
    else this.forget(audience);
  }

  /** The provider no longer accepts long-lived questions: back to fresh ones. */
  forget(audience: string): void {
    this.audiences.delete(audience);
    for (const [id, stored] of this.queries) {
      if (stored.audience === audience) this.queries.delete(id);
    }
  }
}
