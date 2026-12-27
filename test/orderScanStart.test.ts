// The first search for a used authorization's event starts shortly before its
// order, not at the listing's activation, and only where the token itself
// shows the authorization still unused.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StandardChainEvidence } from "../src/standardRail/evidence.js";
import { LOG_SCAN_OVERLAP_BLOCKS, LogScanPositions } from "../src/standardRail/logScanPositions.js";
import { ORDER_SCAN_MARGIN_SECONDS, orderScanStart } from "../src/standardRail/orderScanStart.js";
import type { StandardListing } from "../src/standardRail/types.js";

const token = `0x${"11".repeat(20)}` as const;
const payer = `0x${"22".repeat(20)}` as const;
const nonce = `0x${"ab".repeat(32)}` as const;
const settlement = `0x${"cd".repeat(32)}` as const;
const cancellation = `0x${"ce".repeat(32)}` as const;
const blockHash = `0x${"ef".repeat(32)}` as const;
const listing = {
  manifest: { payload: { splitterActivationBlockNumber: "100" } },
  commitment: { payload: { canonicalToken: token } },
} as unknown as StandardListing;

const NOW = Date.UTC(2026, 11, 27, 12);
/** 50 days of 0.2-second blocks after the listing's activation. */
const HEAD = 21_600_100n;
const FINALIZED = HEAD - 200n;
const ORDER_AGE_SECONDS = 600;
const orderCreatedAt = new Date(NOW - ORDER_AGE_SECONDS * 1_000);
const ORDER_BLOCK = HEAD - BigInt(ORDER_AGE_SECONDS * 5);
const distance = BigInt((ORDER_AGE_SECONDS + ORDER_SCAN_MARGIN_SECONDS) * 5);

type EventName = "AuthorizationUsed" | "AuthorizationCanceled";
type LogRange = { fromBlock: bigint; toBlock: bigint; event: { name: EventName } };

/** One chain whose authorization is used from its event's block on, in every state read. */
function harness(event: { name: EventName; blockNumber: bigint }) {
  const chain = { head: HEAD, finalized: FINALIZED, events: [event], usedFrom: event.blockNumber };
  const state: { failure?: Error } = {};
  const client = {
    getBlockNumber: vi.fn(async () => chain.head),
    getBlock: vi.fn(async () => ({ number: chain.finalized, hash: blockHash, timestamp: 1_000n })),
    readContract: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) => {
      if (state.failure && blockNumber < chain.finalized) throw state.failure;
      return blockNumber >= chain.usedFrom;
    }),
    getLogs: vi.fn(async (range: LogRange) => chain.events
      .filter(({ name, blockNumber }) => name === range.event.name &&
        blockNumber >= range.fromBlock && blockNumber <= range.toBlock)
      .map(({ name, blockNumber }) => ({
        blockNumber, transactionHash: name === "AuthorizationUsed" ? settlement : cancellation,
      }))),
  };
  const evidence = Object.assign(Object.create(StandardChainEvidence.prototype), {
    logScans: new LogScanPositions(),
    config: { finalityTag: "finalized", manifest: { chainEvidencePolicy: { payload: { maximumLogPageEvents: 100 } } } },
    observe: (_operation: string, work: (endpoint: unknown) => Promise<unknown>) => work({ client }),
    tokenPolicyFacts: vi.fn(async () => undefined),
  }) as StandardChainEvidence;
  const ranges = () => {
    const seen = client.getLogs.mock.calls.map(([range]) => [range.fromBlock, range.toBlock]);
    client.getLogs.mockClear();
    return seen;
  };
  return { evidence, client, chain, state, ranges };
}

const find = (evidence: StandardChainEvidence, createdAt = orderCreatedAt) =>
  evidence.findSettlementTransaction({ listing, payer, nonce, orderCreatedAt: createdAt });
const unpaid = (evidence: StandardChainEvidence) => evidence.proveAuthorizationUnpaid({
  token, payer, nonce, validBefore: 5_000, fromBlock: 101n, orderCreatedAt,
});
/** An error as viem raises it for a JSON-RPC answer. */
const nodeError = (code: number, details: string) =>
  Object.assign(new Error("RPC Request failed."), { name: "RpcRequestError", shortMessage: "RPC Request failed.", version: "2", code, details });
const httpError = (status?: number) =>
  Object.assign(new Error("HTTP request failed."), { name: "HttpRequestError", shortMessage: "HTTP request failed.", version: "2", status });

beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(NOW); });
afterEach(() => { vi.restoreAllMocks(); });

describe("the settlement search of a recent order on an old listing", () => {
  it("finds the payment with one extra read and one log request", async () => {
    const h = harness({ name: "AuthorizationUsed", blockNumber: ORDER_BLOCK + 50n });
    expect(await find(h.evidence)).toBe(settlement);
    expect(h.client.readContract.mock.calls.map(([call]) => call.blockNumber)).toEqual([HEAD, HEAD - distance]);
    expect(h.ranges()).toEqual([[HEAD - distance + 1n, HEAD]]);
  });

  it("steps back when the authorization was already used at the first guess", async () => {
    // Blocks ten times faster than assumed, or a clock far ahead of the chain.
    const h = harness({ name: "AuthorizationUsed", blockNumber: HEAD - 10n * distance });
    expect(await find(h.evidence)).toBe(settlement);
    expect(h.client.readContract.mock.calls.slice(1).map(([call]) => HEAD - call.blockNumber))
      .toEqual([distance, 4n * distance, 16n * distance]);
    expect(h.ranges()[0]![0]).toBe(HEAD - 16n * distance + 1n);
  });

  it("starts at the activation when no guess shows it unused", async () => {
    const h = harness({ name: "AuthorizationUsed", blockNumber: 5_000n });
    expect(await find(h.evidence)).toBe(settlement);
    expect(h.client.readContract).toHaveBeenCalledTimes(4);
    expect(h.ranges()[0]).toEqual([101n, 10_100n]);
  });

  it("never starts before the activation", async () => {
    const h = harness({ name: "AuthorizationUsed", blockNumber: 5_000n });
    expect(await find(h.evidence, new Date(0))).toBe(settlement);
    expect(h.client.readContract).toHaveBeenCalledOnce();
    expect(h.ranges()[0]).toEqual([101n, 10_100n]);
  });

  it("starts at the activation when the endpoint has no earlier state", async () => {
    const h = harness({ name: "AuthorizationUsed", blockNumber: ORDER_BLOCK + 50n });
    h.state.failure = nodeError(-32000, "missing trie node");
    expect(await find(h.evidence)).toBe(settlement);
    expect(h.ranges()[0]).toEqual([101n, 10_100n]);
  });

  it("starts at the activation when the order's creation time is unusable", async () => {
    const h = harness({ name: "AuthorizationUsed", blockNumber: ORDER_BLOCK + 50n });
    expect(await find(h.evidence, new Date(Number.NaN))).toBe(settlement);
    expect(h.ranges()[0]).toEqual([101n, 10_100n]);
  });

  it.each([
    ["refuses it", httpError(403)],
    ["times out on it", Object.assign(new Error("timed out"), { name: "TimeoutError" })],
  ])("starts at the activation when the endpoint %s", async (_case, failure) => {
    const h = harness({ name: "AuthorizationUsed", blockNumber: ORDER_BLOCK + 50n });
    h.state.failure = failure;
    expect(await find(h.evidence)).toBe(settlement);
    expect(h.ranges()[0]).toEqual([101n, 10_100n]);
  });

  it("finds a payment the endpoint's log index shows only minutes after its state does", async () => {
    const h = harness({ name: "AuthorizationUsed", blockNumber: HEAD - 10n });
    const indexed = h.chain.events.splice(0);
    expect(await find(h.evidence)).toBeNull();
    // Four minutes of visits, 30 seconds apart, before the index catches up.
    for (let visit = 0; visit < 8; visit += 1) {
      h.chain.head += 150n;
      expect(await find(h.evidence)).toBeNull();
    }
    h.chain.events.push(...indexed);
    h.chain.head += 150n;
    expect(await find(h.evidence)).toBe(settlement);
  });

  it.each([
    ["rate-limited", nodeError(-32005, "rate limit exceeded")],
    ["failing", httpError(503)],
    ["unreachable", httpError()],
    ["locally queued-out", Object.assign(new Error("queue full"), { name: "RpcQueueUnavailableError" })],
  ])("fails the visit instead of loading a %s endpoint with the whole history", async (_case, failure) => {
    const h = harness({ name: "AuthorizationUsed", blockNumber: ORDER_BLOCK + 50n });
    h.state.failure = failure;
    await expect(find(h.evidence)).rejects.toBe(h.state.failure);
    expect(h.client.getLogs).not.toHaveBeenCalled();
    h.state.failure = undefined;
    expect(await find(h.evidence)).toBe(settlement);
  });

  it("resumes after a scan that found nothing, without another guess", async () => {
    const h = harness({ name: "AuthorizationCanceled", blockNumber: ORDER_BLOCK + 50n });
    expect(await find(h.evidence)).toBeNull();
    expect(h.ranges()).toEqual([[HEAD - distance + 1n, HEAD]]);
    h.client.readContract.mockClear();
    // Later visits place the order's age elsewhere; the search is the same.
    vi.mocked(Date.now).mockReturnValue(NOW + 30_000);
    h.chain.head = HEAD + 150n;
    expect(await find(h.evidence)).toBeNull();
    expect(h.client.readContract).toHaveBeenCalledOnce();
    expect(h.ranges()).toEqual([[HEAD + 1n - LOG_SCAN_OVERLAP_BLOCKS, HEAD + 150n]]);
  });
});

describe("the cancellation search of a recent parked order on an old listing", () => {
  it("proves the cancellation from shortly before the order", async () => {
    const h = harness({ name: "AuthorizationCanceled", blockNumber: ORDER_BLOCK + 50n });
    expect(await unpaid(h.evidence)).toMatchObject({ kind: "finalized-cancellation", transactionHash: cancellation });
    expect(h.ranges()).toEqual([[FINALIZED - distance + 1n, FINALIZED]]);
  });

  it("resumes after a scan that found nothing", async () => {
    const h = harness({ name: "AuthorizationUsed", blockNumber: ORDER_BLOCK + 50n });
    expect(await unpaid(h.evidence)).toBeNull();
    h.ranges();
    h.chain.finalized = FINALIZED + 150n;
    expect(await unpaid(h.evidence)).toBeNull();
    expect(h.ranges()).toEqual([[FINALIZED + 1n - LOG_SCAN_OVERLAP_BLOCKS, FINALIZED + 150n]]);
  });
});

describe("the first block of an order's search", () => {
  it("asks nothing when one log request covers the whole listing", async () => {
    const unusedAt = vi.fn(async () => true);
    expect(await orderScanStart({ origin: 101n, toBlock: 10_100n, orderCreatedAt, unusedAt })).toBe(101n);
    expect(unusedAt).not.toHaveBeenCalled();
  });

  it("keeps the margin for an order dated after this clock", async () => {
    const start = await orderScanStart({
      origin: 101n, toBlock: HEAD, orderCreatedAt: new Date(NOW + 3_600_000), unusedAt: async () => true,
    });
    expect(start).toBe(HEAD - BigInt(ORDER_SCAN_MARGIN_SECONDS * 5) + 1n);
  });
});
