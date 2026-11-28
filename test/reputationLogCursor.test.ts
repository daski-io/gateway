import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAddress,
  LimitExceededRpcError,
  MethodNotFoundRpcError,
  RpcRequestError,
  type Address,
  type Hex,
} from "viem";
import { baseSepolia } from "viem/chains";
import type { StandardRailConfig } from "../src/standardRail/config.js";
import { DirectReputationReader } from "../src/standardRail/reputationReader.js";
import { resetRpcEndpointHealth } from "../src/rpc/endpointHealth.js";
import { resetRpcFailoverLogThrottle } from "../src/rpc/failover.js";
import { logger } from "../src/util/logger.js";

const REPUTATION = getAddress("0x1111111111111111111111111111111111111111");
const AGENT_INDEX = getAddress("0x2222222222222222222222222222222222222222");
const IDENTITY = getAddress("0x3333333333333333333333333333333333333333");
const SERVICE = `0x${"22".repeat(32)}` as Hex;
const MANIFEST = `0x${"33".repeat(32)}` as Hex;
const ZERO = `0x${"00".repeat(32)}` as Hex;
const PAYER_A = getAddress("0x5555555555555555555555555555555555555555");
const PAYER_B = getAddress("0x6666666666666666666666666666666666666666");
const OUTCOMES = [{
  providerAgentId: "1", serviceId: SERVICE, outcomeId: "register-domain", listingManifestHash: MANIFEST,
}];

const key = (byte: string) => `0x${byte.repeat(32)}` as Hex;
const blockHash = (block: bigint) => `0x${block.toString(16).padStart(64, "0")}` as Hex;
const agentUri = (name: string) =>
  `data:application/json;base64,${Buffer.from(JSON.stringify({ name })).toString("base64")}`;

interface Order {
  orderKey: Hex;
  payer: Address;
  grossAmount: bigint;
  paidAt: bigint;
  outcome: number;
  confirmation: number;
  outcomeAttestationDelay: bigint;
  outcomeRecorded: boolean;
  reputationEligible: boolean;
  refunded: bigint;
  recoveredAt: bigint;
}

interface Log {
  eventName: string;
  args: Record<string, unknown>;
  blockNumber: bigint;
  blockHash: Hex;
  logIndex: number;
}

interface Call { functionName: string; args?: readonly unknown[] }

/** A ReputationStorage whose every write mines one block and emits its event, unless told to stay silent. */
function fakeChain() {
  const state = {
    head: 100n,
    orders: [] as Order[],
    logs: [] as Log[],
    version: "2.2.0" as unknown,
    /** Registered buyers by lowercase wallet. */
    buyers: new Map<string, { agentId: bigint; name: string }>(),
    /** eth_getLogs answers "method not found", like mainnet.base.org. */
    refuseLogs: false,
    /** eth_getLogs refuses ranges wider than this, like sepolia.base.org. */
    logBlockCap: null as bigint | null,
    /** Every read of the record count fails. */
    countUnavailable: false,
    /** The finality tag's head when it lags the newest block (null: the newest block). */
    safe: null as bigint | null,
    /** Blocks the finality tag's head lags the newest block by, when `safe` is null. */
    safeLag: 0n,
    /** Each head read finds one more block mined. */
    mineOnRead: false,
    /** Writes land in the current block instead of mining one each. */
    sameBlock: false,
  };
  const reads = {
    getBlock: 0,
    getLogs: [] as Array<{ fromBlock: bigint; toBlock: bigint }>,
    readContract: [] as string[],
    multicalls: [] as Array<{ functionNames: string[]; args: unknown[] }>,
  };
  const order = (orderKey: Hex) => state.orders.find((item) => item.orderKey === orderKey)!;
  const answer = (functionName: string, args: readonly unknown[] = []): unknown => {
    switch (functionName) {
      case "getRecordCount":
        if (state.countUnavailable) throw new MethodNotFoundRpcError(new Error("unavailable"));
        return BigInt(state.orders.length);
      case "recordKeys": return state.orders[Number(args[0])]!.orderKey;
      case "getRecord": {
        const item = state.orders.find((candidate) => candidate.orderKey === args[0]);
        if (!item) return { orderKey: ZERO, providerAgentId: 0n, serviceId: ZERO, listingManifestHash: ZERO };
        return {
          orderKey: item.orderKey, providerAgentId: 1n, serviceId: SERVICE, listingManifestHash: MANIFEST,
          payer: item.payer, grossAmount: item.grossAmount, paidAt: item.paidAt, outcome: item.outcome,
          confirmation: item.confirmation, outcomeAttestationDelay: item.outcomeAttestationDelay,
          outcomeRecorded: item.outcomeRecorded, reputationEligible: item.reputationEligible,
        };
      }
      case "refundedAmount": return order(args[0] as Hex).refunded;
      case "getRecovery": {
        const { recoveredAt } = order(args[0] as Hex);
        return [recoveredAt, recoveredAt === 0n ? ZERO : key("ee"), ZERO];
      }
      case "version":
        if (state.version instanceof Error) throw state.version;
        return state.version;
      case "resolve": {
        const buyer = state.buyers.get(String(args[0]).toLowerCase());
        return buyer ? [buyer.agentId, true] : [0n, false];
      }
      case "tokenURI": {
        const buyer = [...state.buyers.values()].find(({ agentId }) => agentId === args[0])!;
        return agentUri(buyer.name);
      }
      default: throw new Error(`unexpected read ${functionName}`);
    }
  };
  const client = {
    getBlock: vi.fn(async () => {
      reads.getBlock++;
      if (state.mineOnRead) state.head += 1n;
      return { number: state.safe ?? state.head - state.safeLag };
    }),
    getLogs: vi.fn(async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      reads.getLogs.push({ fromBlock, toBlock });
      if (state.refuseLogs) throw new MethodNotFoundRpcError(new Error("method not found"), { method: "eth_getLogs" });
      if (state.logBlockCap !== null && toBlock - fromBlock + 1n > state.logBlockCap) {
        throw new LimitExceededRpcError(new RpcRequestError({
          body: {}, url: "https://rpc.example",
          error: { code: -32005, message: `block range is limited to ${state.logBlockCap} blocks` },
        }));
      }
      return state.logs.filter(({ blockNumber }) => blockNumber >= fromBlock && blockNumber <= toBlock);
    }),
    readContract: vi.fn(async ({ functionName, args }: Call) => {
      reads.readContract.push(functionName);
      return answer(functionName, args);
    }),
    multicall: vi.fn(async ({ contracts, allowFailure }: { contracts: Call[]; allowFailure?: boolean }) => {
      reads.multicalls.push({
        functionNames: contracts.map(({ functionName }) => functionName),
        args: contracts.map(({ args }) => args?.[0]),
      });
      return contracts.map(({ functionName, args }) => {
        try {
          const result = answer(functionName, args);
          return allowFailure === false ? result : { status: "success", result };
        } catch (error) {
          if (allowFailure === false) throw error;
          return { status: "failure", error };
        }
      });
    }),
  };
  const land = (eventName: string, orderKey: Hex, silent = false) => {
    if (!state.sameBlock) state.head += 1n;
    if (!silent) {
      const logIndex = state.logs.filter(({ blockNumber }) => blockNumber === state.head).length;
      state.logs.push({ eventName, args: { orderKey }, blockNumber: state.head, blockHash: blockHash(state.head), logIndex });
    }
  };
  return {
    state,
    reads,
    client,
    register(orderKey: Hex, overrides: Partial<Order> = {}, silent = false) {
      state.orders.push({
        orderKey, payer: PAYER_A, grossAmount: 1_000_000n, paidAt: 1_700_000_000n + BigInt(state.orders.length),
        outcome: 0, confirmation: 0, outcomeAttestationDelay: 0n, outcomeRecorded: false,
        reputationEligible: true, refunded: 0n, recoveredAt: 0n, ...overrides,
      });
      land("StandardOrderRegistered", orderKey, silent);
    },
    /** Every write `writes` makes lands in one new block, its logs in order. */
    oneBlock(writes: () => void) {
      state.head += 1n;
      state.sameBlock = true;
      try { writes(); } finally { state.sameBlock = false; }
    },
    /** A reorg replaced `block`: its logs now carry another hash. */
    replaceBlock(block: bigint) {
      for (const log of state.logs) if (log.blockNumber === block) log.blockHash = key("fb");
    },
    outcome(orderKey: Hex, outcome: number, delay: bigint, silent = false) {
      Object.assign(order(orderKey), { outcome, outcomeRecorded: true, outcomeAttestationDelay: delay });
      land("OutcomeRecorded", orderKey, silent);
    },
    confirm(orderKey: Hex, confirmation: number) {
      order(orderKey).confirmation = confirmation;
      land("BuyerConfirmationSubmitted", orderKey);
    },
    revoke(orderKey: Hex) {
      order(orderKey).confirmation = 0;
      land("BuyerConfirmationRevoked", orderKey);
    },
    refund(orderKey: Hex, cumulative: bigint) {
      order(orderKey).refunded = cumulative;
      land("ReputationRefunded", orderKey);
    },
    recover(orderKey: Hex) {
      order(orderKey).recoveredAt = 1_700_000_900n;
      land("OrderRecoveryRecorded", orderKey);
    },
    upgrade() {
      state.head += 1n;
      state.logs.push({ eventName: "Upgraded", args: { implementation: REPUTATION }, blockNumber: state.head, blockHash: blockHash(state.head), logIndex: 0 });
    },
    mine(blocks = 1n) {
      state.head += blocks;
    },
    /** Reads since the last call, by kind. */
    take() {
      const taken = {
        getBlock: reads.getBlock,
        getLogs: reads.getLogs.splice(0),
        readContract: reads.readContract.splice(0),
        multicalls: reads.multicalls.splice(0),
      };
      reads.getBlock = 0;
      return taken;
    },
  };
}

type FakeChain = ReturnType<typeof fakeChain>;

const settlementRows = [{
  order_key: key("a1"), settlement_tx_hash: key("44"), provider_agent_id: "1", service_id: SERVICE,
  listing_manifest_hash: MANIFEST, outcome_id: "register-domain", service_name: "Domain Management",
  skill_name: "Register Domain",
}];

function readerFor(...clients: Array<FakeChain["client"]>): DirectReputationReader {
  const reader = new DirectReputationReader({
    evidenceRpcUrls: clients.map((_, index) => `https://rpc${index}.example`),
    reputationContract: REPUTATION,
    finalityTag: "safe",
    chainProjectionRefreshMs: 90_000,
    manifest: { chainEvidencePolicy: { payload: { maximumLogPageEvents: 1_000 } } },
  } as unknown as StandardRailConfig, baseSepolia, { query: vi.fn(async () => ({ rows: settlementRows })) } as never, {
    agentIndex: AGENT_INDEX,
    identityRegistry: IDENTITY,
  });
  Object.assign(reader, { clients: clients.map((client, index) => ({ host: `rpc${index}.example`, client })) });
  return reader;
}

/** A refresh now (what invalidate() and each 90-second tick start), and the snapshot it leaves. */
async function refresh(reader: DirectReputationReader) {
  reader.invalidate();
  await reader.settled();
  return reader.forOutcomes(OUTCOMES);
}

/** Whether every record was read: only a walk reads `recordKeys`. */
const walked = (reads: ReturnType<FakeChain["take"]>) =>
  reads.multicalls.some(({ functionNames }) => functionNames.includes("recordKeys"));
const orderReads = (reads: ReturnType<FakeChain["take"]>) =>
  reads.multicalls.flatMap(({ functionNames, args }) =>
    functionNames.flatMap((name, index) => name === "getRecord" ? [args[index]] : []));
const resolvedPayers = (reads: ReturnType<FakeChain["take"]>) =>
  reads.multicalls.flatMap(({ functionNames, args }) =>
    functionNames.flatMap((name, index) => name === "resolve" ? [String(args[index]).toLowerCase()] : []));

describe("event-driven reputation projection", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let info: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetRpcEndpointHealth();
    resetRpcFailoverLogThrottle();
    warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    warn.mockRestore();
    info.mockRestore();
  });

  it("walks every record at startup, then re-reads only the orders new logs name and advances the cursor", async () => {
    const chain = fakeChain();
    chain.register(key("a1"));
    chain.register(key("a2"));
    chain.register(key("a3"));
    // The walk's block is more than the reorg margin above the registrations.
    chain.mine(40n);
    const reader = readerFor(chain.client);

    const first = await reader.forOutcomes(OUTCOMES);
    expect(first.safeBlock).toBe("143");
    expect(first.services.get(SERVICE)?.transactionCount).toBe("3");
    const startup = chain.take();
    expect(walked(startup)).toBe(true);
    expect(startup.getLogs).toEqual([]);

    chain.outcome(key("a2"), 0, 120n);
    chain.confirm(key("a3"), 1);
    const second = await refresh(reader);
    const pass = chain.take();
    expect(walked(pass)).toBe(false);
    // One log query from just below the walk's block to the head, then one
    // multicall for the two orders the logs name, with the record count.
    expect(pass.getLogs).toEqual([{ fromBlock: 143n + 1n - 32n, toBlock: 145n }]);
    expect(pass.multicalls[0]!.functionNames).toEqual([
      "getRecordCount",
      "getRecord", "refundedAmount", "getRecovery",
      "getRecord", "refundedAmount", "getRecovery",
    ]);
    expect(orderReads(pass)).toEqual([key("a2"), key("a3")]);
    expect(second.safeBlock).toBe("145");
    expect(second.services.get(SERVICE)).toMatchObject({
      completedCount: "1", confirmedCount: "1", averageFulfillmentSeconds: 120, safeBlock: "145",
    });

    // The cursor moved to 145: the next query starts just below it, and the
    // logs it reads again inside the margin are not applied twice.
    chain.mine(2n);
    const third = await refresh(reader);
    const idle = chain.take();
    expect(idle.getLogs).toEqual([{ fromBlock: 145n + 1n - 32n, toBlock: 147n }]);
    expect(idle.multicalls).toEqual([]);
    expect(third.safeBlock).toBe("147");
    expect(third.services.get(SERVICE)).toEqual({ ...second.services.get(SERVICE)!, safeBlock: "147" });
  });

  it("makes no log query while the head has not moved past the cursor", async () => {
    const chain = fakeChain();
    chain.register(key("a1"));
    const reader = readerFor(chain.client);
    await reader.forOutcomes(OUTCOMES);
    const before = reader.refreshedAt()!;
    chain.take();

    await new Promise((resolve) => setTimeout(resolve, 5));
    const snapshot = await refresh(reader);
    const reads = chain.take();
    expect(reads.getBlock).toBe(1);
    expect(reads.getLogs).toEqual([]);
    expect(reads.multicalls).toEqual([]);
    expect(reads.readContract).toEqual([]);
    expect(snapshot.safeBlock).toBe("101");
    // A pass that finds nothing new is still a successful refresh.
    expect(reader.refreshedAt()!.getTime()).toBeGreaterThan(before.getTime());
  });

  it("presents exactly what a full walk of the same chain state presents", async () => {
    const chain = fakeChain();
    chain.state.buyers.set(PAYER_A.toLowerCase(), { agentId: 7n, name: "Alpha Buyer" });
    chain.register(key("a1"), { grossAmount: 4_000_000n });
    chain.register(key("a2"), { payer: PAYER_B });
    const follower = readerFor(chain.client);
    await follower.forOutcomes(OUTCOMES);

    // Every kind of event, new orders among them, over several passes.
    chain.outcome(key("a1"), 0, 100n);
    chain.confirm(key("a1"), 1);
    chain.register(key("a3"), { grossAmount: 250_000n });
    chain.register(key("a4"), { reputationEligible: false, payer: PAYER_B });
    await refresh(follower);
    chain.outcome(key("a2"), 1, 300n);
    chain.confirm(key("a2"), 2);
    chain.recover(key("a2"));
    chain.outcome(key("a3"), 1, 50n);
    chain.refund(key("a3"), 50_000n);
    chain.state.buyers.set(PAYER_B.toLowerCase(), { agentId: 8n, name: "Beta Buyer" });
    await refresh(follower);
    chain.confirm(key("a3"), 1);
    chain.revoke(key("a3"));
    chain.register(key("a5"));
    chain.outcome(key("a5"), 2, 10n);
    chain.mine(3n);
    const followed = await refresh(follower);
    expect(walked(chain.take())).toBe(true); // the startup walk only
    expect(followed.services.get(SERVICE)).toMatchObject({
      transactionCount: "4", completedCount: "1", failedCount: "2", canceledCount: "1", recoveredCount: "1",
      confirmedCount: "1", notConfirmedCount: "1", totalRefunded: "50000",
    });

    const fresh = readerFor(chain.client);
    const walkedSnapshot = await fresh.forOutcomes(OUTCOMES);
    expect(walked(chain.take())).toBe(true);
    expect(followed).toEqual(walkedSnapshot);
    expect(followed.services.get(SERVICE)!.recentPurchases.map((purchase) => purchase.buyerName))
      .toEqual(expect.arrayContaining(["Alpha Buyer", "Beta Buyer"]));
  });

  it("walks every record when the log query fails, keeps serving, and returns to the cursor once logs answer", async () => {
    const chain = fakeChain();
    chain.register(key("a1"));
    const reader = readerFor(chain.client);
    await reader.forOutcomes(OUTCOMES);
    chain.take();

    chain.state.refuseLogs = true;
    chain.outcome(key("a1"), 0, 60n);
    const fallback = await refresh(reader);
    const first = chain.take();
    expect(first.getLogs).toHaveLength(1);
    expect(walked(first)).toBe(true);
    expect(fallback.services.get(SERVICE)).toMatchObject({ completedCount: "1", safeBlock: "102" });
    expect(warn).toHaveBeenCalledWith(
      "public reputation log query failed; walking every record instead",
      expect.anything(),
    );

    // Still refused: walked again, and the failure is not logged again.
    chain.register(key("a2"));
    const again = await refresh(reader);
    expect(walked(chain.take())).toBe(true);
    expect(again.services.get(SERVICE)?.transactionCount).toBe("2");
    expect(warn.mock.calls.filter((call: unknown[]) => String(call[0]).startsWith("public reputation log query failed")))
      .toHaveLength(1);

    // Logs answer again: the cursor continues from the last walk.
    chain.state.refuseLogs = false;
    chain.confirm(key("a2"), 1);
    const recovered = await refresh(reader);
    const resumed = chain.take();
    expect(walked(resumed)).toBe(false);
    // The first pass after a walk applies the logs inside the margin below
    // the walk's block once (a1's lie there too); later passes only new ones.
    expect(orderReads(resumed)).toEqual([key("a1"), key("a2")]);
    expect(recovered.services.get(SERVICE)).toMatchObject({ confirmedCount: "1", safeBlock: "104" });
    expect(info).toHaveBeenCalledWith("public reputation log cursor recovered");
  });

  it("keeps the last snapshot when the log query and the walk both fail", async () => {
    const chain = fakeChain();
    chain.register(key("a1"));
    const reader = readerFor(chain.client);
    const first = await reader.forOutcomes(OUTCOMES);

    chain.state.refuseLogs = true;
    chain.state.countUnavailable = true;
    chain.outcome(key("a1"), 0, 60n);
    expect(await refresh(reader)).toBe(first);
    expect(warn).toHaveBeenCalledWith(
      "public reputation projection refresh failed; serving the last snapshot",
      expect.anything(),
    );

    chain.state.refuseLogs = false;
    chain.state.countUnavailable = false;
    const recovered = await refresh(reader);
    expect(recovered.services.get(SERVICE)).toMatchObject({ completedCount: "1", safeBlock: "102" });
  });

  it("splits the log range for an endpoint with a block cap and walks when no split is accepted", async () => {
    const chain = fakeChain();
    chain.register(key("a1"));
    const reader = readerFor(chain.client);
    await reader.forOutcomes(OUTCOMES);
    chain.take();

    // A 20-block cap: the 33-block range is read in halves.
    chain.state.logBlockCap = 20n;
    chain.outcome(key("a1"), 0, 60n);
    const split = await refresh(reader);
    const capped = chain.take();
    expect(walked(capped)).toBe(false);
    expect(capped.getLogs.length).toBeGreaterThan(1);
    expect(capped.getLogs.every(({ fromBlock, toBlock }, index) =>
      index === 0 || toBlock - fromBlock + 1n <= 20n)).toBe(true);
    expect(split.services.get(SERVICE)?.completedCount).toBe("1");

    // A primary that refuses every range, even one block, and a fallback
    // without eth_getLogs: the refresh walks every record on the primary.
    const primary = fakeChain();
    primary.register(key("b1"));
    const fallback = fakeChain();
    fallback.state.refuseLogs = true;
    const both = readerFor(primary.client, fallback.client);
    await both.forOutcomes(OUTCOMES);
    primary.take();
    primary.state.logBlockCap = 0n;
    primary.outcome(key("b1"), 2, 5n);
    fallback.state.head = primary.state.head;
    const walkedSnapshot = await refresh(both);
    expect(walked(primary.take())).toBe(true);
    expect(fallback.reads.getLogs).toHaveLength(1);
    expect(walkedSnapshot.services.get(SERVICE)?.canceledCount).toBe("1");
  });

  it("walks once a day and logs any change the cursor missed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-28T00:00:00Z"));
    const chain = fakeChain();
    chain.register(key("a1"));
    chain.register(key("a2"));
    chain.mine(40n);
    const reader = readerFor(chain.client);
    await reader.forOutcomes(OUTCOMES);
    chain.take();

    // An outcome whose event the cursor never sees.
    chain.outcome(key("a1"), 0, 30n, true);
    vi.setSystemTime(new Date("2026-11-28T23:00:00Z"));
    const missed = await refresh(reader);
    expect(walked(chain.take())).toBe(false);
    expect(missed.services.get(SERVICE)?.completedCount).toBe("0");

    vi.setSystemTime(new Date("2026-11-29T00:00:01Z"));
    chain.confirm(key("a2"), 1);
    const daily = await refresh(reader);
    const reads = chain.take();
    // The cursor catches up first, then every record is read at its head.
    expect(reads.getLogs).toHaveLength(1);
    expect(walked(reads)).toBe(true);
    expect(daily.services.get(SERVICE)).toMatchObject({ completedCount: "1", confirmedCount: "1", safeBlock: "144" });
    expect(warn).toHaveBeenCalledWith(
      "public reputation log cursor missed chain changes; the daily walk corrected them",
      { block: "144", differing: 1, extra: 0 },
    );

    // The next day starts over: an ordinary refresh follows the cursor again.
    chain.mine();
    await refresh(reader);
    expect(walked(chain.take())).toBe(false);
  });

  it("re-resolves buyer names for the orders events name and every buyer hourly", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-28T00:00:00Z"));
    const chain = fakeChain();
    chain.state.buyers.set(PAYER_A.toLowerCase(), { agentId: 7n, name: "Alpha Buyer" });
    chain.state.buyers.set(PAYER_B.toLowerCase(), { agentId: 8n, name: "Beta Buyer" });
    chain.register(key("a1"));
    chain.register(key("a2"), { payer: PAYER_B });
    chain.mine(40n);
    const reader = readerFor(chain.client);
    await reader.forOutcomes(OUTCOMES);
    expect(resolvedPayers(chain.take()).sort()).toEqual([PAYER_A, PAYER_B].map((payer) => payer.toLowerCase()).sort());

    // Names change in the identity registry, which the cursor does not watch.
    chain.state.buyers.set(PAYER_A.toLowerCase(), { agentId: 7n, name: "Alpha Renamed" });
    chain.state.buyers.set(PAYER_B.toLowerCase(), { agentId: 8n, name: "Beta Renamed" });
    chain.mine();
    const names = (snapshot: Awaited<ReturnType<typeof refresh>>) =>
      snapshot.services.get(SERVICE)!.recentPurchases.map((purchase) => purchase.buyerName).sort();
    expect(names(await refresh(reader))).toEqual(["Alpha Buyer", "Beta Buyer"]);
    expect(resolvedPayers(chain.take())).toEqual([]);

    // An event on PAYER_B's order re-resolves that buyer only.
    chain.confirm(key("a2"), 1);
    expect(names(await refresh(reader))).toEqual(["Alpha Buyer", "Beta Renamed"]);
    expect(resolvedPayers(chain.take())).toEqual([PAYER_B.toLowerCase()]);

    // An hour after the last full resolution every buyer is resolved again.
    vi.setSystemTime(new Date("2026-11-28T01:00:00Z"));
    chain.mine();
    expect(names(await refresh(reader))).toEqual(["Alpha Renamed", "Beta Renamed"]);
    expect(resolvedPayers(chain.take()).sort()).toEqual([PAYER_A, PAYER_B].map((payer) => payer.toLowerCase()).sort());
  });

  it("refreshes at once after Daski's own write and repeats a refresh a write interrupted", async () => {
    const chain = fakeChain();
    chain.register(key("a1"));
    const reader = readerFor(chain.client);
    const first = await reader.forOutcomes(OUTCOMES);
    chain.take();

    chain.outcome(key("a1"), 0, 45n);
    reader.invalidate();
    // The last snapshot is served while the refresh runs.
    expect(await reader.forOutcomes(OUTCOMES)).toBe(first);
    await reader.settled();
    const after = await reader.forOutcomes(OUTCOMES);
    expect(after.services.get(SERVICE)).toMatchObject({ completedCount: "1", safeBlock: "102" });
    expect(chain.take().getLogs).toHaveLength(1);

    // A write that lands while a refresh is already reading the chain gets a refresh of its own.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    chain.client.getBlock.mockImplementationOnce(async () => {
      const number = chain.state.head;
      await held;
      return { number };
    });
    chain.mine();
    reader.invalidate();
    chain.confirm(key("a1"), 1);
    reader.invalidate();
    release();
    await reader.settled();
    const latest = await reader.forOutcomes(OUTCOMES);
    expect(latest.services.get(SERVICE)).toMatchObject({ confirmedCount: "1", safeBlock: "104" });
  });

  it.each([
    {
      label: "the contract is upgraded",
      change: (chain: FakeChain) => chain.upgrade(),
    },
    {
      label: "the record count differs from the projection",
      change: (chain: FakeChain) => {
        chain.state.orders.push({ ...chain.state.orders[0]!, orderKey: key("a9") });
        chain.outcome(key("a1"), 0, 10n);
      },
    },
    {
      label: "the cursor is more than a log window behind",
      change: (chain: FakeChain) => chain.mine(10_001n),
    },
  ])("walks every record when $label", async ({ change }) => {
    const chain = fakeChain();
    chain.register(key("a1"));
    const reader = readerFor(chain.client);
    await reader.forOutcomes(OUTCOMES);
    chain.take();

    change(chain);
    const snapshot = await refresh(reader);
    expect(walked(chain.take())).toBe(true);
    expect(snapshot.safeBlock).toBe(chain.state.head.toString());
    expect(snapshot.services.get(SERVICE)?.transactionCount).toBe(String(chain.state.orders.length));
    expect(warn).not.toHaveBeenCalled();
  });

  it("refreshes on the 90-second schedule by default with a log pass", async () => {
    vi.useFakeTimers();
    try {
      const chain = fakeChain();
      chain.register(key("a1"));
      const reader = new DirectReputationReader({
        evidenceRpcUrls: ["https://rpc0.example"], reputationContract: REPUTATION, finalityTag: "safe",
        manifest: { chainEvidencePolicy: { payload: { maximumLogPageEvents: 1_000 } } },
      } as unknown as StandardRailConfig, baseSepolia, { query: vi.fn(async () => ({ rows: [] })) } as never, {
        agentIndex: AGENT_INDEX, identityRegistry: IDENTITY,
      });
      Object.assign(reader, { clients: [{ host: "rpc0.example", client: chain.client }] });
      await reader.forOutcomes(OUTCOMES);
      chain.take();
      reader.start();
      chain.outcome(key("a1"), 0, 20n);
      await vi.advanceTimersByTimeAsync(89_000);
      expect(chain.take().getBlock).toBe(0);
      await vi.advanceTimersByTimeAsync(1_000);
      await reader.settled();
      const reads = chain.take();
      expect(reads.getLogs).toHaveLength(1);
      expect(walked(reads)).toBe(false);
      expect((await reader.forOutcomes(OUTCOMES)).services.get(SERVICE)?.completedCount).toBe("1");
      reader.stop();
    } finally {
      vi.useRealTimers();
    }
  });
  it("applies several logs of one block in log order, once", async () => {
    const chain = fakeChain();
    chain.register(key("a1"));
    chain.mine(40n);
    const reader = readerFor(chain.client);
    await reader.forOutcomes(OUTCOMES);
    chain.take();

    // Two registrations with the same payment time and two outcomes in one block.
    chain.oneBlock(() => {
      chain.register(key("a2"), { paidAt: 1_700_000_000n });
      chain.register(key("a3"), { paidAt: 1_700_000_000n });
      chain.outcome(key("a1"), 0, 30n);
      chain.outcome(key("a2"), 1, 40n);
    });
    expect(chain.state.logs.filter(({ blockNumber }) => blockNumber === chain.state.head).map(({ logIndex }) => logIndex))
      .toEqual([0, 1, 2, 3]);
    const followed = await refresh(reader);
    const pass = chain.take();
    expect(walked(pass)).toBe(false);
    // One multicall re-reads the three orders (the other resolves their buyer).
    expect(pass.multicalls.filter(({ functionNames }) => functionNames.includes("getRecord"))).toHaveLength(1);
    expect(orderReads(pass)).toEqual([key("a2"), key("a3"), key("a1")]);
    expect(followed.services.get(SERVICE)).toMatchObject({ transactionCount: "3", completedCount: "1", failedCount: "1" });

    // The same block inside the margin of the next pass is not applied again.
    chain.mine();
    await refresh(reader);
    expect(chain.take().multicalls).toEqual([]);
    // New orders keep the contract's order, so tied payment times present as a walk does.
    chain.mine();
    const current = await refresh(reader);
    expect(current).toEqual(await readerFor(chain.client).forOutcomes(OUTCOMES));
  });

  it("re-reads an order whose block a reorg replaced inside the margin", async () => {
    const chain = fakeChain();
    chain.register(key("a1"));
    chain.mine(40n);
    const reader = readerFor(chain.client);
    await reader.forOutcomes(OUTCOMES);
    chain.outcome(key("a1"), 0, 30n);
    const block = chain.state.head;
    expect((await refresh(reader)).services.get(SERVICE)?.completedCount).toBe("1");
    chain.take();

    // The block that carried the outcome is replaced by one that records it Failed.
    chain.replaceBlock(block);
    chain.state.orders[0]!.outcome = 1;
    chain.mine();
    const snapshot = await refresh(reader);
    const pass = chain.take();
    expect(walked(pass)).toBe(false);
    expect(orderReads(pass)).toEqual([key("a1")]);
    expect(snapshot.services.get(SERVICE)).toMatchObject({ completedCount: "0", failedCount: "1" });
  });

  it("walks every record when a log names an order the projection does not hold", async () => {
    const chain = fakeChain();
    chain.register(key("a1"));
    chain.mine(40n);
    const reader = readerFor(chain.client);
    await reader.forOutcomes(OUTCOMES);
    chain.take();

    // a2's registration log is missed; its outcome's log is not.
    chain.register(key("a2"), {}, true);
    chain.outcome(key("a2"), 0, 10n);
    const snapshot = await refresh(reader);
    expect(walked(chain.take())).toBe(true);
    expect(snapshot.services.get(SERVICE)).toMatchObject({ transactionCount: "2", completedCount: "1" });
    expect(info).toHaveBeenCalledWith("public reputation projection walks every record", {
      reason: "a reputation log names an order the projection does not hold",
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("walks again after a failed version read until the version answers", async () => {
    const chain = fakeChain();
    chain.register(key("a1"));
    chain.outcome(key("a1"), 1, 10n);
    chain.recover(key("a1"));
    chain.state.version = new Error("rpc offline");
    const reader = readerFor(chain.client);
    const first = await reader.forOutcomes(OUTCOMES);
    expect(first.services.get(SERVICE)).toMatchObject({ failedCount: "1", recoveredCount: null });
    chain.take();

    // The head has not moved, yet the refresh walks again to read the version.
    const unread = await refresh(reader);
    expect(walked(chain.take())).toBe(true);
    expect(unread.services.get(SERVICE)?.recoveredCount).toBeNull();

    chain.state.version = "2.2.0";
    const read = await refresh(reader);
    expect(walked(chain.take())).toBe(true);
    expect(read.services.get(SERVICE)).toMatchObject({ failedCount: "1", recoveredCount: "1" });

    // Once read, the cursor takes over again.
    chain.mine();
    await refresh(reader);
    expect(walked(chain.take())).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it("finds a registration whose log was missed within an hour by the record count", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-28T00:00:00Z"));
    const chain = fakeChain();
    chain.register(key("a1"));
    chain.mine(40n);
    const reader = readerFor(chain.client);
    await reader.forOutcomes(OUTCOMES);
    chain.take();

    // An hour on, a pass that re-reads nothing reads the count on its own; it matches.
    vi.setSystemTime(new Date("2026-11-28T01:00:00Z"));
    chain.mine();
    await refresh(reader);
    let reads = chain.take();
    expect(reads.readContract).toEqual(["getRecordCount"]);
    expect(walked(reads)).toBe(false);
    chain.mine();
    await refresh(reader);
    expect(chain.take().readContract).toEqual([]);

    // A registration whose log is missed, on passes that touch nothing.
    chain.register(key("a2"), {}, true);
    vi.setSystemTime(new Date("2026-11-28T01:30:00Z"));
    chain.mine();
    expect((await refresh(reader)).services.get(SERVICE)?.transactionCount).toBe("1");
    reads = chain.take();
    expect(reads.readContract).toEqual([]);
    expect(walked(reads)).toBe(false);

    // The next hourly count differs: the refresh walks and shows it.
    vi.setSystemTime(new Date("2026-11-28T02:00:01Z"));
    chain.mine();
    const counted = await refresh(reader);
    reads = chain.take();
    expect(reads.readContract[0]).toBe("getRecordCount");
    expect(walked(reads)).toBe(true);
    expect(counted.services.get(SERVICE)?.transactionCount).toBe("2");
    expect(info).toHaveBeenCalledWith("public reputation projection walks every record", {
      reason: "the record count differs from the projection",
    });
  });

  it("refreshes after Daski's own write at doubling gaps until the head reaches its block, for at most 5 minutes", async () => {
    vi.useFakeTimers();
    const chain = fakeChain();
    chain.register(key("a1"));
    chain.mine(40n);
    const reader = readerFor(chain.client);
    await reader.forOutcomes(OUTCOMES);
    chain.take();

    // The write lands in a block the finality tag's head has not reached.
    chain.state.safe = chain.state.head;
    chain.outcome(key("a1"), 0, 30n);
    reader.invalidate(chain.state.head);
    await reader.settled();
    expect(chain.take()).toMatchObject({ getBlock: 1, getLogs: [] });
    // Each catch-up refresh whose head has not moved is a single block read:
    // 10 seconds after the write, then 20 seconds after that.
    await vi.advanceTimersByTimeAsync(9_999);
    expect(chain.take().getBlock).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await reader.settled();
    expect(chain.take()).toMatchObject({ getBlock: 1, getLogs: [], multicalls: [], readContract: [] });
    await vi.advanceTimersByTimeAsync(19_999);
    expect(chain.take().getBlock).toBe(0);

    chain.state.safe = null;
    await vi.advanceTimersByTimeAsync(1);
    await reader.settled();
    expect(chain.take().getLogs).toHaveLength(1);
    expect((await reader.forOutcomes(OUTCOMES)).services.get(SERVICE)?.completedCount).toBe("1");
    // Reached: the catch-up refreshes stop.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(chain.take().getBlock).toBe(0);

    // A head that never reaches the write: at once, then 10, 30, 70 and 150
    // seconds after it; the next gap would end past the 5-minute limit.
    chain.state.safe = chain.state.head;
    chain.confirm(key("a1"), 1);
    reader.invalidate(chain.state.head);
    await reader.settled();
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    await reader.settled();
    const waited = chain.take();
    expect(waited.getBlock).toBe(5);
    expect(waited.getLogs).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(chain.take().getBlock).toBe(0);
    reader.stop();
  });

  it("skips a scheduled refresh within 15 seconds of another", async () => {
    vi.useFakeTimers();
    const chain = fakeChain();
    chain.register(key("a1"));
    const reader = readerFor(chain.client);
    await reader.forOutcomes(OUTCOMES);
    reader.start();

    // A write's refresh at 80 seconds stands in for the tick at 90.
    await vi.advanceTimersByTimeAsync(80_000);
    chain.mine();
    reader.invalidate();
    await reader.settled();
    chain.take();
    await vi.advanceTimersByTimeAsync(10_000);
    await reader.settled();
    expect(chain.take().getBlock).toBe(0);
    // A refresh 20 seconds before the tick at 180 does not stand in for it.
    await vi.advanceTimersByTimeAsync(70_000);
    chain.mine();
    reader.invalidate();
    await reader.settled();
    chain.take();
    await vi.advanceTimersByTimeAsync(20_000);
    await reader.settled();
    expect(chain.take().getBlock).toBe(1);
    reader.stop();
  });

  it("ends a log failure streak only when a log query answers", async () => {
    const chain = fakeChain();
    chain.register(key("a1"));
    const reader = readerFor(chain.client);
    await reader.forOutcomes(OUTCOMES);

    chain.state.refuseLogs = true;
    chain.mine();
    await refresh(reader);
    // A pass with no new blocks makes no log query, so it proves nothing.
    await refresh(reader);
    expect(chain.take().getLogs).toHaveLength(1);
    chain.mine();
    await refresh(reader);
    const failures = () => warn.mock.calls.filter((call: unknown[]) =>
      String(call[0]).startsWith("public reputation log query failed"));
    expect(failures()).toHaveLength(1);
    expect(info).not.toHaveBeenCalledWith("public reputation log cursor recovered");

    chain.state.refuseLogs = false;
    chain.mine();
    await refresh(reader);
    expect(info).toHaveBeenCalledWith("public reputation log cursor recovered");
  });

  it("makes no catch-up refreshes while the log query is refused", async () => {
    vi.useFakeTimers();
    const chain = fakeChain();
    chain.register(key("a1"));
    chain.mine(40n);
    const reader = readerFor(chain.client);
    await reader.forOutcomes(OUTCOMES);

    // The log query starts failing: the refresh reads every record.
    chain.state.refuseLogs = true;
    chain.mine();
    await refresh(reader);
    expect(walked(chain.take())).toBe(true);

    // A write lands above a finality head that keeps moving but lags it, so
    // each catch-up refresh would find new blocks and read every record again.
    chain.mine(10n);
    chain.outcome(key("a1"), 0, 30n);
    chain.state.safeLag = 8n;
    chain.state.mineOnRead = true;
    reader.invalidate(chain.state.head);
    await reader.settled();
    // The write's own refresh, as before...
    const own = chain.take();
    expect(own.getBlock).toBe(2);
    expect(walked(own)).toBe(true);
    // ...and nothing until the ordinary schedule.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await reader.settled();
    const after = chain.take();
    expect(after.getBlock).toBe(0);
    expect(walked(after)).toBe(false);
  });
});
