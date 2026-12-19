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
    const now = Math.floor(Date.now() / 1000);
    const terminal = { orderId: "ord", taskId: "task", state: providerState, resultHash: hash("2"), completedAt: now - 5 };
    const payload = {
      orderId: "ord", taskId: "task", state: providerState,
      operations: { schemaVersion: 1, revision, observedAt: now, fulfillment: null, support: null, recovery: null },
      ...(["completed", "failed", "canceled"].includes(providerState) ? { terminalAttestation: {
        payload: terminal, signature: await provider.signMessage({ message: { raw: canonicalHash(terminal) } }),
      } } : {}),
    };
    const signature = await provider.signMessage({ message: { raw: canonicalHash(payload) } });
    return new Response(JSON.stringify({ ...payload, signature }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const persistOperations = vi.fn(async (_orderId: string, operations: { revision: number }) => {
    storedRevision = operations.revision;
    return "stored" as const;
  });
  const journal = {
    assertActionChallengeOpen: vi.fn(async () => undefined),
    consumeActionChallenge: vi.fn(async () => undefined),
  };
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
    journal,
    payerSignature: { verifyPayerTypedData: vi.fn(async () => ({ verifiedVia: "recovery" as const })) },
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
  let nonce = 0;
  const payerRead = (request: Record<string, unknown> = {}) => {
    const now = Math.floor(Date.now() / 1000);
    nonce += 1;
    return service.performAction({ handle: "handle", action: "status", request, authorization: {
      orderId: "ord", action: "status", method: "POST",
      absoluteResourceUri: "https://gateway.example/orders/handle/actions/status",
      requestHash: canonicalHash(request), nonce: `0x${nonce.toString(16).padStart(64, "0")}` as Hex,
      issuedAt: now, validBefore: now + 120, signature: `0x${"ab".repeat(65)}` as Hex,
    } }) as Promise<Record<string, unknown>>;
  };
  return {
    order, providerFetch, persistOperations, store, journal, read, payerRead,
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

  it("asks the provider again once the order's capability epoch has moved", async () => {
    // An input, cancellation or support request moves it, on whichever
    // replica took the action.
    const { order, providerFetch, payerRead } = setup();

    await payerRead();
    order.capabilityEpoch = 1;
    await payerRead();

    expect(providerFetch).toHaveBeenCalledTimes(2);
  });

  it("refuses an answer a read stored after a buyer action began and moved the epoch", async () => {
    // The read began on the order before the action; the action moved the
    // epoch while the read waited on the provider.
    const { order, providerFetch, store, payerRead } = setup();
    (store as Record<string, unknown>).findByHandle = async () => ({ ...order });
    providerFetch.mockImplementationOnce(async (...args: Parameters<typeof providerFetch>) => {
      order.capabilityEpoch = 1;
      return providerFetch.getMockImplementation()!(...args);
    });

    await payerRead();
    await payerRead();

    expect(providerFetch).toHaveBeenCalledTimes(2);
  });

  it("checks and spends the payer's authorization on a reused answer, and keeps it from read capabilities", async () => {
    const { providerFetch, journal, payerRead, read } = setup();

    const first = await payerRead();
    const second = await payerRead();
    await read();

    expect(second).toEqual(first);
    expect(journal.assertActionChallengeOpen).toHaveBeenCalledTimes(2);
    expect(journal.consumeActionChallenge).toHaveBeenCalledTimes(2);
    expect(providerFetch.mock.calls.map(call => JSON.parse(String(call[2].body)).authorization.type ?? "payer"))
      .toEqual(["payer", "DaskiReadCap"]);
  });

  it("serves a terminal answer again once the order is fulfilled", async () => {
    const { providerFetch, read, providerMoves } = setup();
    providerMoves("completed");

    const first = await read();
    const second = await read();

    expect(first).toMatchObject({ state: "completed", orderState: "FULFILLED" });
    expect(second).toEqual(first);
    expect(providerFetch).toHaveBeenCalledTimes(1);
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
    ["submitted", "INPUT_REQUIRED", false],
  ])("%s on %s: %s", (providerState, orderState, ahead) => {
    expect(providerStateAhead(providerState, orderState)).toBe(ahead);
  });
});

describe("StatusAnswerCache", () => {
  const answer = {
    providerTaskId: "task", requestHash: hash("a"), via: "payer" as const, orderState: "DISPATCHED", capabilityEpoch: 0,
    response: { state: "working" }, revision: 1,
  };
  const ask = { providerTaskId: "task", requestHash: hash("a"), via: "payer" as const, orderState: "DISPATCHED", capabilityEpoch: 0 };

  it("returns a remembered answer asked the same way and drops one asked otherwise", () => {
    const cache = new StatusAnswerCache({ now: () => 1_000 });
    for (const other of [
      { providerTaskId: "other" }, { requestHash: hash("b") }, { via: "read-capability" as const },
      { orderState: "INPUT_REQUIRED" }, { capabilityEpoch: 1 },
    ]) {
      cache.remember("ord", answer);
      expect(cache.candidate("ord", ask)).toMatchObject({ revision: 1, storedAtMs: 1_000 });
      expect(cache.candidate("ord", { ...ask, ...other })).toBeNull();
      expect(cache.size).toBe(0);
    }
  });

  it("drops an answer at its maximum age", () => {
    let now = 0;
    const cache = new StatusAnswerCache({ maxAgeMs: 30_000, now: () => now });
    cache.remember("ord", answer);

    now = 29_999;
    expect(cache.candidate("ord", ask)).not.toBeNull();
    now = 30_000;
    expect(cache.candidate("ord", ask)).toBeNull();
    cache.close();
  });

  it("removes an answer nobody reads again once its maximum age has passed", () => {
    vi.useFakeTimers();
    const cache = new StatusAnswerCache({ maxAgeMs: STATUS_ANSWER_MAX_AGE_MS });
    cache.remember("a", answer);
    vi.advanceTimersByTime(10_000);
    cache.remember("b", answer);

    vi.advanceTimersByTime(STATUS_ANSWER_MAX_AGE_MS - 10_000);
    expect(cache.size).toBe(1);
    vi.advanceTimersByTime(10_000);
    expect(cache.size).toBe(0);
    expect(cache.storedBytes).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps at most its bound, dropping the oldest", () => {
    const cache = new StatusAnswerCache({ maxEntries: 2, now: () => 0 });
    cache.remember("a", answer);
    cache.remember("b", answer);
    cache.remember("a", answer);
    cache.remember("c", answer);

    expect(cache.size).toBe(2);
    expect(cache.candidate("b", ask)).toBeNull();
    expect(cache.candidate("a", ask)).not.toBeNull();
    expect(cache.candidate("c", ask)).not.toBeNull();
    cache.close();
  });

  it("never keeps a large answer and keeps within its byte budget", () => {
    const cache = new StatusAnswerCache({ maxAnswerBytes: 100, budgetBytes: 150, now: () => 0 });
    expect(cache.remember("big", { ...answer, response: { pad: "x".repeat(200) } })).toBe(false);
    expect(cache.size).toBe(0);

    const sized = { ...answer, response: { pad: "x".repeat(70) } };
    expect(cache.remember("a", sized)).toBe(true);
    expect(cache.remember("b", sized)).toBe(true);

    expect(cache.size).toBe(1);
    expect(cache.candidate("a", ask)).toBeNull();
    expect(cache.storedBytes).toBeLessThanOrEqual(150);
    cache.close();
  });
});
