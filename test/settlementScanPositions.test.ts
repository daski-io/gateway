// A used authorization with no AuthorizationUsed event (a cancelled nonce)
// is scanned on every recovery visit until its order closes. The first visit
// scans the listing's whole history here, where the order is as old as the
// listing (orderScanStart.test.ts has recent orders); later visits only the
// newer blocks.
import { describe, expect, it, vi } from "vitest";
import { StandardChainEvidence } from "../src/standardRail/evidence.js";
import { LOG_SCAN_OVERLAP_BLOCKS, LogScanPositions } from "../src/standardRail/logScanPositions.js";
import type { StandardListing } from "../src/standardRail/types.js";

const token = `0x${"11".repeat(20)}` as const;
const payer = `0x${"22".repeat(20)}` as const;
const nonce = `0x${"ab".repeat(32)}` as const;
const otherNonce = `0x${"ac".repeat(32)}` as const;
const settlement = `0x${"cd".repeat(32)}` as const;
const cancellation = `0x${"ce".repeat(32)}` as const;
const blockHash = `0x${"ef".repeat(32)}` as const;
const listing = {
  manifest: { payload: { splitterActivationBlockNumber: "100" } },
  commitment: { payload: { canonicalToken: token } },
} as unknown as StandardListing;

type EventName = "AuthorizationUsed" | "AuthorizationCanceled";
type LogRange = { fromBlock: bigint; toBlock: bigint; event: { name: EventName }; args: { nonce: string } };
type Log = { blockNumber: bigint; transactionHash: string | null };
interface ChainEvent { name: EventName; nonce: string; blockNumber: bigint; transactionHash: string | null }

/**
 * One chain: its heads, the authorization's state and its events. A log
 * query returns exactly the events of its name and nonce inside its range,
 * so a scan finds an event only if its range covers the event's block.
 */
function harness() {
  const chain = {
    head: 25_100n,
    finalized: 25_000n,
    used: true,
    failing: false,
    events: [] as ChainEvent[],
  };
  const client = {
    getBlockNumber: vi.fn(async () => chain.head),
    getBlock: vi.fn(async () => ({ number: chain.finalized, hash: blockHash, timestamp: 1_000n })),
    readContract: vi.fn(async () => chain.used),
    getLogs: vi.fn(async (range: LogRange): Promise<Log[]> => {
      if (chain.failing) throw new Error("endpoint failed");
      return chain.events
        .filter((event) => event.name === range.event.name && event.nonce === range.args.nonce &&
          event.blockNumber >= range.fromBlock && event.blockNumber <= range.toBlock)
        .map(({ blockNumber, transactionHash }) => ({ blockNumber, transactionHash }));
    }),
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
  const used = (blockNumber: bigint, transactionHash: string = settlement) =>
    chain.events.push({ name: "AuthorizationUsed", nonce, blockNumber, transactionHash });
  const canceled = (blockNumber: bigint) =>
    chain.events.push({ name: "AuthorizationCanceled", nonce, blockNumber, transactionHash: cancellation });
  return { evidence, client, chain, ranges, used, canceled };
}

const find = (evidence: StandardChainEvidence, forNonce: `0x${string}` = nonce) =>
  evidence.findSettlementTransaction({ listing, payer, nonce: forNonce, orderCreatedAt: new Date(0) });
const unpaid = (evidence: StandardChainEvidence) =>
  evidence.proveAuthorizationUnpaid({ token, payer, nonce, validBefore: 5_000, fromBlock: 101n, orderCreatedAt: new Date(0) });

describe("the settlement search of a cancelled authorization", () => {
  it("scans the whole history first, then only the blocks after the last scan with a reorg overlap", async () => {
    const h = harness();
    expect(await find(h.evidence)).toBeNull();
    expect(h.ranges()).toEqual([[101n, 10_100n], [10_101n, 20_100n], [20_101n, 25_100n]]);

    h.chain.head = 25_115n;
    expect(await find(h.evidence)).toBeNull();
    expect(h.ranges()).toEqual([[25_101n - LOG_SCAN_OVERLAP_BLOCKS, 25_115n]]);

    h.chain.head = 25_130n;
    expect(await find(h.evidence)).toBeNull();
    expect(h.ranges()).toEqual([[25_116n - LOG_SCAN_OVERLAP_BLOCKS, 25_130n]]);
    expect(h.client.readContract).toHaveBeenCalledTimes(3);
  });

  it("finds a settlement that appears in the newer blocks, and keeps reading them until it closes", async () => {
    const h = harness();
    await find(h.evidence);
    h.ranges();
    h.chain.head = 25_120n;
    h.used(25_110n);
    expect(await find(h.evidence)).toBe(settlement);
    expect(h.ranges()).toEqual([[25_101n - LOG_SCAN_OVERLAP_BLOCKS, 25_120n]]);
    // A found settlement records nothing: the next visit reads the same blocks.
    h.chain.head = 25_125n;
    expect(await find(h.evidence)).toBe(settlement);
    expect(h.ranges()).toEqual([[25_101n - LOG_SCAN_OVERLAP_BLOCKS, 25_125n]]);
  });

  it("finds a settlement that appears 1,400 blocks below the last clean scan, inside the overlap", async () => {
    const h = harness();
    expect(await find(h.evidence)).toBeNull();
    // A reorg, or an endpoint whose log index trailed its head, shows an
    // event below the block the first scan found nothing at or below.
    h.used(25_100n - 1_400n);
    h.chain.head = 25_115n;
    expect(await find(h.evidence)).toBe(settlement);
  });

  it("misses one that appears 1,600 blocks below the last clean scan, past the overlap (the bound)", async () => {
    const h = harness();
    expect(await find(h.evidence)).toBeNull();
    h.used(25_100n - 1_600n);
    h.chain.head = 25_115n;
    // Only a reorg or index lag deeper than LOG_SCAN_OVERLAP_BLOCKS hides it.
    // The order is not labeled unpaid: its used authorization sends it to
    // LEGAL_HOLD (or keeps a parked order parked), as a cancellation would.
    expect(await find(h.evidence)).toBeNull();
    expect(h.ranges().at(-1)).toEqual([25_101n - LOG_SCAN_OVERLAP_BLOCKS, 25_115n]);
    // A restart's first visit scans the whole history again and finds it.
    const restarted = harness();
    restarted.chain.events = h.chain.events;
    restarted.chain.head = 25_115n;
    expect(await find(restarted.evidence)).toBe(settlement);
  });

  it("still refuses an ambiguous use history in the newer blocks", async () => {
    const h = harness();
    await find(h.evidence);
    h.chain.head = 25_120n;
    h.used(25_105n);
    h.used(25_110n);
    await expect(find(h.evidence)).rejects.toThrow("Authorization use history is ambiguous");
  });

  it("scans nothing while the authorization is unused, and then starts from the activation", async () => {
    const h = harness();
    h.chain.used = false;
    expect(await find(h.evidence)).toBeNull();
    expect(h.client.getLogs).not.toHaveBeenCalled();
    h.chain.used = true;
    expect(await find(h.evidence)).toBeNull();
    expect(h.ranges()[0]).toEqual([101n, 10_100n]);
  });

  it("does not advance past a scan that failed", async () => {
    const h = harness();
    await find(h.evidence);
    h.ranges();
    h.chain.head = 25_200n;
    h.chain.failing = true;
    await expect(find(h.evidence)).rejects.toThrow("endpoint failed");
    h.ranges();
    h.chain.failing = false;
    expect(await find(h.evidence)).toBeNull();
    expect(h.ranges()).toEqual([[25_101n - LOG_SCAN_OVERLAP_BLOCKS, 25_200n]]);
  });

  it("keeps what it knows when an endpoint behind the last one answers", async () => {
    const h = harness();
    await find(h.evidence);
    h.ranges();
    h.chain.head = 25_050n;
    expect(await find(h.evidence)).toBeNull();
    expect(h.ranges()).toEqual([[25_101n - LOG_SCAN_OVERLAP_BLOCKS, 25_050n]]);
    h.chain.head = 25_110n;
    expect(await find(h.evidence)).toBeNull();
    expect(h.ranges()).toEqual([[25_101n - LOG_SCAN_OVERLAP_BLOCKS, 25_110n]]);
  });

  it("keeps each order's position apart", async () => {
    const h = harness();
    await find(h.evidence);
    h.ranges();
    expect(await find(h.evidence, otherNonce)).toBeNull();
    expect(h.ranges()[0]).toEqual([101n, 10_100n]);
  });
});

describe("the cancellation search of a parked authorization", () => {
  it("scans to the finality tag from the activation first, then only newer blocks", async () => {
    const h = harness();
    expect(await unpaid(h.evidence)).toBeNull();
    expect(h.client.getBlock).toHaveBeenCalledWith({ blockTag: "finalized" });
    expect(h.ranges()).toEqual([[101n, 10_100n], [10_101n, 20_100n], [20_101n, 25_000n]]);

    h.chain.finalized = 25_015n;
    expect(await unpaid(h.evidence)).toBeNull();
    expect(h.ranges()).toEqual([[25_001n - LOG_SCAN_OVERLAP_BLOCKS, 25_015n]]);
  });

  it("proves a cancellation that reaches the finality tag later", async () => {
    const h = harness();
    await unpaid(h.evidence);
    h.ranges();
    h.chain.finalized = 25_030n;
    h.canceled(25_020n);
    expect(await unpaid(h.evidence)).toMatchObject({
      kind: "finalized-cancellation", transactionHash: cancellation, blockNumber: "25030",
    });
    expect(h.ranges()).toEqual([[25_001n - LOG_SCAN_OVERLAP_BLOCKS, 25_030n]]);
  });

  it("finds a cancellation that appears 50 blocks below the last clean scan, inside the overlap", async () => {
    const h = harness();
    expect(await unpaid(h.evidence)).toBeNull();
    h.canceled(25_000n - 50n);
    h.chain.finalized = 25_015n;
    expect(await unpaid(h.evidence)).toMatchObject({ kind: "finalized-cancellation", transactionHash: cancellation });
  });

  it("scans nothing while the authorization is unused at the finality tag", async () => {
    const h = harness();
    h.chain.used = false;
    expect(await unpaid(h.evidence)).toBeNull();
    expect(h.client.getLogs).not.toHaveBeenCalled();
  });

  it("is a search of its own, apart from the settlement search", async () => {
    const h = harness();
    await find(h.evidence);
    h.ranges();
    await unpaid(h.evidence);
    expect(h.ranges()[0]).toEqual([101n, 10_100n]);
  });
});

describe("log scan positions", () => {
  it("never resumes below the origin", () => {
    const positions = new LogScanPositions();
    positions.noMatchThrough("order", 110n);
    expect(positions.fromBlock("order", 101n)).toBe(101n);
    expect(positions.fromBlock("unknown", 101n)).toBe(101n);
  });

  it("forgets the least recently scanned order past its bound", () => {
    const positions = new LogScanPositions(2);
    positions.noMatchThrough("first", 5_000n);
    positions.noMatchThrough("second", 5_000n);
    positions.noMatchThrough("first", 5_010n);
    positions.noMatchThrough("third", 5_000n);
    expect(positions.fromBlock("second", 1n)).toBe(1n);
    expect(positions.fromBlock("first", 1n)).toBe(5_011n - LOG_SCAN_OVERLAP_BLOCKS);
    expect(positions.fromBlock("third", 1n)).toBe(5_001n - LOG_SCAN_OVERLAP_BLOCKS);
  });
});
