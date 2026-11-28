// The catalog refresh's chain read, through the real viem transports: every
// request is answered offline by the RPC stub, so the counts below are the
// JSON-RPC requests an endpoint would bill.
import {
  decodeFunctionData,
  encodeErrorResult,
  encodeFunctionResult,
  getAddress,
  multicall3Abi,
  numberToHex,
  parseAbi,
  zeroHash,
  type Hex,
} from "viem";
import { baseSepolia } from "viem/chains";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { Config } from "../src/config.js";
import {
  identityRegistryAbi,
  providerRegistryAbi,
  reputationStorageAbi,
  serviceRegistryAbi,
} from "../src/marketplace/abis.js";
import { CachedMarketplaceChainReader } from "../src/marketplace/cachedReader.js";
import { MarketplaceNotFoundError, ViemMarketplaceChainReader } from "../src/marketplace/reader.js";
import type { FinalityTag } from "../src/util/finalityTag.js";
import { resetRpcEndpointHealth } from "../src/rpc/endpointHealth.js";
import { resetRpcFailoverLogThrottle } from "../src/rpc/failover.js";
import { logger } from "../src/util/logger.js";
import { INTERNAL_ERROR, stubRpcFetch, type StubbedRpcRequest } from "./helpers/rpcStub.js";

const PRIMARY = "https://primary.example.test/";
const FALLBACK = "https://fallback.example.test/";
const IDENTITY = getAddress("0x1111111111111111111111111111111111111111");
const PROVIDERS = getAddress("0x2222222222222222222222222222222222222222");
const SERVICES = getAddress("0x3333333333333333333333333333333333333333");
const REPUTATION = getAddress("0x4444444444444444444444444444444444444444");
const OWNER = getAddress("0x5555555555555555555555555555555555555555");
const WALLET = getAddress("0x6666666666666666666666666666666666666666");
const SERVICE_ID = `0x${"22".repeat(32)}` as Hex;
const MULTICALL3 = baseSepolia.contracts.multicall3.address.toLowerCase();
// Above Multicall3's deployment on Base Sepolia, as every live block is.
const TAGGED_BLOCK = 30_000_100n;
const SAFE_BLOCK = 30_000_200n;
const abi = [...identityRegistryAbi, ...providerRegistryAbi, ...serviceRegistryAbi, ...reputationStorageAbi];
const revert = (reason: string) => encodeErrorResult({
  abi: parseAbi(["error Error(string message)"]), errorName: "Error", args: [reason],
});

interface Chain {
  providerActive: boolean;
  serviceRow: "registered" | "empty";
  /** Calls that revert as a registry does for an unknown id. */
  reverts: ReadonlySet<string>;
  /** Calls that fail with no revert data, as a node fault or a missing contract does. */
  empty?: ReadonlySet<string>;
}

function block(number: bigint) {
  return {
    number: numberToHex(number), hash: `0x${number.toString(16).padStart(64, "0")}`,
    parentHash: `0x${"00".repeat(32)}`, timestamp: "0x1", transactions: [],
  };
}

function result(functionName: string, chain: Chain): Hex {
  switch (functionName) {
    case "getService":
      return encodeFunctionResult({ abi: serviceRegistryAbi, functionName: "getService", result: {
        providerAgentId: chain.serviceRow === "empty" ? 0n : 7n,
        serviceId: chain.serviceRow === "empty" ? zeroHash : SERVICE_ID,
        serviceSlug: "service", version: "1", serviceURI: "https://provider.example/card.json",
        serviceWallet: WALLET, serviceWalletOwner: OWNER, serviceWalletAgentWallet: WALLET,
        createdAt: 1n, active: true,
      } });
    case "getProvider":
      return encodeFunctionResult({ abi: providerRegistryAbi, functionName: "getProvider", result: {
        agentId: 7n, registrationTime: 1n, isActive: chain.providerActive,
      } });
    case "ownerOf":
      return encodeFunctionResult({ abi: identityRegistryAbi, functionName: "ownerOf", result: OWNER });
    case "getAgentWallet":
      return encodeFunctionResult({ abi: identityRegistryAbi, functionName: "getAgentWallet", result: WALLET });
    case "tokenURI":
      return encodeFunctionResult({ abi: identityRegistryAbi, functionName: "tokenURI", result: "data:application/json,{}" });
    case "getServiceCountByProvider":
      return encodeFunctionResult({ abi: serviceRegistryAbi, functionName: "getServiceCountByProvider", result: 1n });
    case "getServicesByProviderPaginated":
      return encodeFunctionResult({ abi: serviceRegistryAbi, functionName: "getServicesByProviderPaginated", result: [SERVICE_ID] });
    case "getProviderStats":
      return encodeFunctionResult({ abi: reputationStorageAbi, functionName: "getProviderStats", result: [1n, 2n, 3n, 4n, 5n, 6n] });
    case "getServiceStats":
      return encodeFunctionResult({ abi: reputationStorageAbi, functionName: "getServiceStats", result: [1n, 2n, 3n, 4n, 5n, 6n, 7n] });
    default:
      throw new Error(`unexpected call ${functionName}`);
  }
}

/** Answers block reads, single calls and Multicall3 batches from one chain state. */
function answer(chain: Chain) {
  return ({ method, params }: StubbedRpcRequest) => {
    if (method === "eth_getBlockByNumber") return { result: block(params[0] === "safe" ? SAFE_BLOCK : TAGGED_BLOCK) };
    if (method !== "eth_call") throw new Error(`unexpected method ${method}`);
    const [{ to, data }] = params as [{ to: string; data: Hex }];
    if (to.toLowerCase() === MULTICALL3) {
      const { args } = decodeFunctionData({ abi: multicall3Abi, data });
      const calls = (args as unknown as [readonly { callData: Hex }[]])[0];
      return { result: encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: calls.map(({ callData }) => {
        const { functionName } = decodeFunctionData({ abi, data: callData });
        if (chain.empty?.has(functionName)) return { success: false, returnData: "0x" as Hex };
        return chain.reverts.has(functionName)
          ? { success: false, returnData: revert("not registered") }
          : { success: true, returnData: result(functionName, chain) };
      }) }) };
    }
    const { functionName } = decodeFunctionData({ abi, data });
    if (chain.reverts.has(functionName)) {
      return { error: { code: 3, message: "execution reverted", data: revert("not registered") } };
    }
    return { result: result(functionName, chain) };
  };
}

const reader = (finalityTag: FinalityTag) => new ViemMarketplaceChainReader({
  finalityTag,
  marketplaceContracts: {
    identityRegistry: IDENTITY, agentIndex: IDENTITY, providerRegistry: PROVIDERS,
    serviceRegistry: SERVICES, validationRegistry: IDENTITY, reputationStorage: REPUTATION,
  },
} as Config, [PRIMARY, FALLBACK], baseSepolia);

const live: Chain = { providerActive: true, serviceRow: "registered", reverts: new Set() };
let warn: MockInstance<(message: string, details?: unknown) => void>;

beforeEach(() => {
  resetRpcEndpointHealth();
  resetRpcFailoverLogThrottle();
  warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  warn.mockRestore();
});

describe("the registration authority read", () => {
  it.each(["safe", "finalized"] as const)(
    "reads one %s block and one multicall pinned to it, where getProvider and getService read 13 times", async (tag) => {
      const fetchFn = stubRpcFetch(answer(live));
      vi.stubGlobal("fetch", fetchFn);
      const subject = reader(tag);
      const pinnedBlock = tag === "safe" ? SAFE_BLOCK : TAGGED_BLOCK;

      await expect(subject.getRegistrationAuthority(7n, SERVICE_ID)).resolves.toEqual({
        blockNumber: pinnedBlock.toString(),
        provider: { agentId: "7", active: true, identity: { owner: OWNER, agentWallet: WALLET } },
        service: {
          providerAgentId: "7", serviceId: SERVICE_ID, serviceSlug: "service", version: "1",
          serviceUri: "https://provider.example/card.json", serviceWallet: WALLET, createdAt: "1", active: true,
        },
      });
      const lean = fetchFn.calls.splice(0);
      expect(lean.map(({ url, method }) => [url, method])).toEqual([
        [PRIMARY, "eth_getBlockByNumber"], [PRIMARY, "eth_call"],
      ]);
      expect(lean[0]!.params[0]).toBe(tag);
      const [call, pinned] = lean[1]!.params as [{ to: string }, string];
      expect(call.to.toLowerCase()).toBe(MULTICALL3);
      expect(pinned).toBe(numberToHex(pinnedBlock));

      // The public views' reads of the same registration, for comparison.
      await Promise.all([subject.getProvider(7n), subject.getService(SERVICE_ID)]);
      expect(fetchFn.calls).toHaveLength(13);
    });

  it("answers an inactive provider as a fact, not a failure", async () => {
    vi.stubGlobal("fetch", stubRpcFetch(answer({ ...live, providerActive: false })));
    await expect(reader("safe").getRegistrationAuthority(7n, SERVICE_ID))
      .resolves.toMatchObject({ provider: { agentId: "7", active: false } });
  });

  it.each([
    ["getService", "service"],
    ["getProvider", "provider"],
    ["ownerOf", "agent"],
    ["getAgentWallet", "agent"],
  ] as const)("reports a reverted %s as an unknown %s without trying the fallback", async (call, kind) => {
    const fetchFn = stubRpcFetch(answer({ ...live, reverts: new Set([call]) }));
    vi.stubGlobal("fetch", fetchFn);
    const failure = await reader("safe").getRegistrationAuthority(7n, SERVICE_ID).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(MarketplaceNotFoundError);
    expect((failure as MarketplaceNotFoundError).kind).toBe(kind);
    expect(fetchFn.calls.every(({ url }) => url === PRIMARY)).toBe(true);
  });

  it("reports the service registry's verdict first when the provider is unknown too", async () => {
    vi.stubGlobal("fetch", stubRpcFetch(answer({ ...live, reverts: new Set(["getService", "getProvider", "ownerOf"]) })));
    await expect(reader("safe").getRegistrationAuthority(7n, SERVICE_ID))
      .rejects.toMatchObject({ name: "MarketplaceNotFoundError", kind: "service" });
  });

  it("treats an empty service row as an unknown service", async () => {
    vi.stubGlobal("fetch", stubRpcFetch(answer({ ...live, serviceRow: "empty" })));
    await expect(reader("safe").getRegistrationAuthority(7n, SERVICE_ID))
      .rejects.toMatchObject({ name: "MarketplaceNotFoundError", kind: "service" });
  });

  it("moves the whole observation to the fallback when the primary's batch fails", async () => {
    const fetchFn = stubRpcFetch((request) => request.url === PRIMARY && request.method === "eth_call"
      ? INTERNAL_ERROR
      : answer(live)(request));
    vi.stubGlobal("fetch", fetchFn);
    await expect(reader("safe").getRegistrationAuthority(7n, SERVICE_ID))
      .resolves.toMatchObject({ provider: { active: true }, service: { active: true } });
    expect(fetchFn.calls.filter(({ url }) => url === FALLBACK).map(({ method }) => method))
      .toEqual(["eth_getBlockByNumber", "eth_call"]);
    expect(warn).toHaveBeenCalledWith("marketplace RPC fallback selected", expect.objectContaining({
      operation: "marketplace.getRegistrationAuthority",
    }));
  });

  it.each(["getService", "getProvider", "ownerOf", "getAgentWallet"])(
    "moves to the fallback, not to not-found, when %s fails without revert data in a batch that otherwise answers",
    async (call) => {
      const fetchFn = stubRpcFetch((request) => request.url === PRIMARY
        ? answer({ ...live, empty: new Set([call]) })(request)
        : answer(live)(request));
      vi.stubGlobal("fetch", fetchFn);
      await expect(reader("safe").getRegistrationAuthority(7n, SERVICE_ID)).resolves.toMatchObject({
        provider: { agentId: "7", active: true, identity: { owner: OWNER, agentWallet: WALLET } },
        service: { serviceId: SERVICE_ID, active: true },
      });
      expect(fetchFn.calls.map(({ url, method }) => [url, method])).toEqual([
        [PRIMARY, "eth_getBlockByNumber"], [PRIMARY, "eth_call"],
        [FALLBACK, "eth_getBlockByNumber"], [FALLBACK, "eth_call"],
      ]);
    });

  it("fails as an outage, never not-found, when every endpoint's batch carries a call without revert data", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", stubRpcFetch(answer({ ...live, empty: new Set(["getProvider"]) })));
    const pending = reader("safe").getRegistrationAuthority(7n, SERVICE_ID).catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    const failure = await pending;
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(MarketplaceNotFoundError);
  });

  it("fails, never answers, when every endpoint fails", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", stubRpcFetch((request) => request.method === "eth_call" ? INTERNAL_ERROR : answer(live)(request)));
    const pending = reader("safe").getRegistrationAuthority(7n, SERVICE_ID).catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    const failure = await pending;
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(MarketplaceNotFoundError);
  });

  it("is never served from the public cache", async () => {
    const fetchFn = stubRpcFetch(answer(live));
    vi.stubGlobal("fetch", fetchFn);
    const cached = new CachedMarketplaceChainReader(reader("safe"));
    await cached.getRegistrationAuthority(7n, SERVICE_ID);
    await cached.getRegistrationAuthority(7n, SERVICE_ID);
    expect(fetchFn.calls.filter(({ method }) => method === "eth_call")).toHaveLength(2);
  });
});
