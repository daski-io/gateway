import { afterEach, describe, expect, it, vi } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { canonicalHash } from "../src/standardRail/canonical.js";
import { COMMITTED_KEYS_ONLY } from "../src/standardRail/providerAuthority.js";
import { issueReadCapability } from "../src/standardRail/readCapability.js";
import { providerStateAhead, StandardRailService } from "../src/standardRail/service.js";
import { localGatewaySigners } from "../src/standardRail/signer.js";
import { StatusAnswerCache, STATUS_ANSWER_MAX_AGE_MS } from "../src/standardRail/statusAnswerCache.js";
import type { StandardOrderRecord } from "../src/standardRail/types.js";

// A buyer's status read after dispatch costs the gateway one signed lifecycle
// grant per provider call. While the order has not changed, the provider's
// last verified answer is served again without asking the provider, so
// without a new signature.
const provider = privateKeyToAccount(`0x${"12".repeat(32)}`);
const key = Buffer.alloc(32, 7);
const hash = (n: string) => `0x${n.repeat(64)}` as Hex;

afterEach(() => vi.useRealTimers());

function setup() {
  let revision = 1;
  let storedRevision: number | null = null;
  let providerState = "working";
  const order = {
    orderId: "ord", providerTaskId: "task", state: "DISPATCHED", payer: provider.address, capabilityEpoch: 0,
    orderKey: hash("1"), grossAmount: "1000000",
    listing: {
      providerControlProfile: { payload: {
        providerAudience: "provider.example", lifecycleUrl: "https://provider.example/standard-rail/lifecycle",
        timeoutMs: 3_000, maxResponseBytes: 65_536,
      } },
      commitment: { payload: {
        providerAuthorityKey: provider.address, providerTerminalAttestationKey: provider.address, providerAgentId: "1",
      } },
    },
  } as unknown as StandardOrderRecord;
  const providerFetch = vi.fn(async (_listing: unknown, _url: string, init: RequestInit) => {
    const asked = JSON.parse(String(init.body)) as { action: string };
    if (asked.action !== "status") throw new Error(`${asked.action} POST captured`);
    const payload = {
      orderId: "ord", taskId: "task", state: providerState,
      operations: { schemaVersion: 1, revision, observedAt: Math.floor(Date.now() / 1000), fulfillment: null, support: null, recovery: null },
    };
    const signature = await provider.signMessage({ message: { raw: canonicalHash(payload) } });
    return new Response(JSON.stringify({ ...payload, signature }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const persistOperations = vi.fn(async (_orderId: string, operations: { revision: number }) => {
    storedRevision = operations.revision;
    return "stored" as const;
  });
  const store = {
    findByHandle: async () => order,
    loadOperations: vi.fn(async () => storedRevision === null ? null : {
      operations: { revision: storedRevision }, accumulatedWaitSeconds: 0, originalTerminal: null, verifiedAt: 0,
    }),
    persistOperations,
    transition: vi.fn(async (current: StandardOrderRecord, to: StandardOrderRecord["state"]) => {
      order.state = to;
      return { ...current, state: to };
    }),
    bumpCapabilityEpoch: vi.fn(async () => undefined),
  };
  const service = Object.assign(Object.create(StandardRailService.prototype), {
    providerWallets: COMMITTED_KEYS_ONLY,
    assertRailFence: async () => undefined,
    store,
    appConfig: { chainId: 84532, publicUrl: "https://gateway.example" },
    railConfig: { encryptionKey: key, gatewayAudience: "gateway.example", environment: "testnet",
      signers: localGatewaySigners(`0x${"34".repeat(32)}`), dispatchTimeoutMs: 3_000 },
    providerFetch,
    validateResponse: vi.fn(async () => undefined),
    signedReceipt: async () => null,
    confirmationState: { stored: async () => null },
    submissionStatus: async () => null,
  }) as StandardRailService;
  const { readCapability } = issueReadCapability({
    key, orderId: "ord", payer: provider.address, audience: "gateway.example", capabilityEpoch: 0, ttlSeconds: 600,
  });
  const read = (action: "status" | "artifact" = "status", request: Record<string, unknown> = {}) =>
    service.performAction({ handle: "handle", action, request, readCapability }) as Promise<Record<string, unknown>>;
  return {
    order, providerFetch, persistOperations, store, read,
    providerMoves: (state: string) => { providerState = state; revision += 1; },
    workerStores: (next: number) => { storedRevision = next; },
  };
}

describe("status answer reuse", () => {
  it("answers a repeated status read from the provider's last answer, asking the provider once", async () => {
    const { providerFetch, persistOperations, read } = setup();

    const first = await read();
    const second = await read();

    expect(providerFetch).toHaveBeenCalledTimes(1);
    expect(persistOperations).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(second).toMatchObject({ state: "working", orderState: "DISPATCHED", operations: { revision: 1 } });
  });

  it("asks the provider again once the stored operations move to a new revision", async () => {
    const { providerFetch, read, providerMoves, workerStores } = setup();

    await read();
    providerMoves("working");
    workerStores(2);
    const after = await read();

    expect(providerFetch).toHaveBeenCalledTimes(2);
    expect(after).toMatchObject({ operations: { revision: 2 } });
  });

  it("asks the provider again once the order's state has moved", async () => {
    const { order, providerFetch, read, providerMoves } = setup();

    await read();
    order.state = "INPUT_REQUIRED";
    providerMoves("input-required");
    const after = await read();

    expect(providerFetch).toHaveBeenCalledTimes(2);
    expect(after).toMatchObject({ state: "input-required", orderState: "INPUT_REQUIRED" });
  });

  it("asks the provider again once the remembered answer is too old", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { providerFetch, read } = setup();

    await read();
    vi.setSystemTime(Date.now() + STATUS_ANSWER_MAX_AGE_MS);
    await read();

    expect(providerFetch).toHaveBeenCalledTimes(2);
  });

  it("does not answer one request with another request's answer", async () => {
    const { providerFetch, read } = setup();

    await read("status", {});
    await read("status", { detail: "documents" });

    expect(providerFetch).toHaveBeenCalledTimes(2);
  });

  it("forgets the answer on any other order action", async () => {
    const { providerFetch, read } = setup();

    await read();
    await expect(read("artifact")).rejects.toThrow("artifact POST captured");
    await read();

    expect(providerFetch.mock.calls.map(call => JSON.parse(String(call[2].body)).action))
      .toEqual(["status", "artifact", "status"]);
  });

  it("does not serve an answer whose transition the order has not made yet", async () => {
    // The transition lost to the recovery worker's lease: the next read must
    // reach the provider's answer again so it can move the order then.
    const { order, providerFetch, store, read, providerMoves } = setup();
    providerMoves("input-required");
    store.transition.mockImplementationOnce(async () => {
      throw new Error("ORDER_TRANSITION_CONFLICT");
    });
    (store as Record<string, unknown>).findById = async () => order;

    const first = await read();
    const second = await read();

    expect(first).toMatchObject({ state: "input-required", orderState: "DISPATCHED" });
    expect(second).toMatchObject({ state: "input-required", orderState: "INPUT_REQUIRED" });
    expect(providerFetch).toHaveBeenCalledTimes(2);
  });

  it("asks the provider when the stored operations cannot be read", async () => {
    const { providerFetch, store, read } = setup();

    await read();
    store.loadOperations.mockRejectedValueOnce(new Error("database unavailable"));
    await read();

    expect(providerFetch).toHaveBeenCalledTimes(2);
  });
});

describe("providerStateAhead", () => {
  it.each([
    ["input-required", "DISPATCHED", true],
    ["input-required", "INPUT_REQUIRED", false],
    ["working", "INPUT_REQUIRED", true],
    ["working", "DISPATCHED", false],
    ["completed", "DISPATCHED", true],
    ["completed", "INPUT_REQUIRED", true],
    ["completed", "FULFILLED", false],
    ["failed", "DISPATCHED", true],
    ["canceled", "INPUT_REQUIRED", true],
    ["failed", "PROVIDER_FAILED", false],
    ["submitted", "DISPATCHED", false],
  ])("%s on %s: %s", (providerState, orderState, ahead) => {
    expect(providerStateAhead(providerState, orderState)).toBe(ahead);
  });
});

describe("StatusAnswerCache", () => {
  const answer = { providerTaskId: "task", requestHash: hash("a"), via: "payer" as const, response: {}, revision: 1, orderState: "DISPATCHED" };
  const ask = { providerTaskId: "task", requestHash: hash("a"), via: "payer" as const, orderState: "DISPATCHED" };

  it("returns a remembered answer asked the same way and drops one asked otherwise", () => {
    const cache = new StatusAnswerCache(30_000, 10, () => 1_000);
    cache.remember("ord", answer);

    expect(cache.candidate("ord", ask)).toMatchObject({ revision: 1, storedAtMs: 1_000 });
    expect(cache.candidate("ord", { ...ask, via: "read-capability" })).toBeNull();
    cache.remember("ord", answer);
    expect(cache.candidate("ord", { ...ask, providerTaskId: "other" })).toBeNull();
    expect(cache.size).toBe(0);
  });

  it("drops an answer at its maximum age", () => {
    let now = 0;
    const cache = new StatusAnswerCache(30_000, 10, () => now);
    cache.remember("ord", answer);

    now = 29_999;
    expect(cache.candidate("ord", ask)).not.toBeNull();
    now = 30_000;
    expect(cache.candidate("ord", ask)).toBeNull();
  });

  it("keeps at most its bound, dropping the oldest", () => {
    const cache = new StatusAnswerCache(30_000, 2, () => 0);
    cache.remember("a", answer);
    cache.remember("b", answer);
    cache.remember("a", answer);
    cache.remember("c", answer);

    expect(cache.size).toBe(2);
    expect(cache.candidate("b", ask)).toBeNull();
    expect(cache.candidate("a", ask)).not.toBeNull();
    expect(cache.candidate("c", ask)).not.toBeNull();
  });
});
