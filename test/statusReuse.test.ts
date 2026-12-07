import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { canonicalHash } from "../src/standardRail/canonical.js";
import { operationsSchema } from "../src/standardRail/operationsSchema.js";
import { fulfillmentClock, observeOperations } from "../src/standardRail/operationsStore.js";
import { COMMITTED_KEYS_ONLY } from "../src/standardRail/providerAuthority.js";
import { StandardProviderDispatch } from "../src/standardRail/providerDispatch.js";
import { localGatewaySigners } from "../src/standardRail/signer.js";
import {
  FRESH_STATUS_QUERY_SECONDS,
  REUSABLE_STATUS_QUERY_SECONDS,
  STATUS_QUERY_RENEWAL_SECONDS,
  STATUS_REUSE_HEADER,
  StatusQueryReuse,
} from "../src/standardRail/statusReuse.js";
import type {
  DispatchStatusQueryV1,
  SignedEnvelope,
  StandardListing,
  StandardOrderRecord,
} from "../src/standardRail/types.js";

const hash = (byte: string): Hex => `0x${byte.repeat(64)}` as Hex;
const GATEWAY_KEY = `0x${"11".repeat(32)}` as Hex;
const PROVIDER = privateKeyToAccount(`0x${"22".repeat(32)}` as Hex);
const AUDIENCE = "provider.example";
const DISPATCH_HASH = hash("9");
const TASK_ID = "task-1";
const T0 = 1_790_000_000;

type Query = SignedEnvelope<DispatchStatusQueryV1>;

function listing(audience = AUDIENCE): StandardListing {
  return {
    commitment: { payload: {
      providerAuthorityKey: PROVIDER.address,
      providerTerminalAttestationKey: PROVIDER.address,
      providerAgentId: "7",
    } },
    providerControlProfile: { payload: {
      providerAudience: audience,
      dispatchUrl: `https://${audience}/dispatch`,
      dispatchStatusUrl: `https://${audience}/dispatch/status`,
      timeoutMs: 1_000,
      maxResponseBytes: 16_384,
    } },
  } as unknown as StandardListing;
}

function order(orderId = "order-1", state: StandardOrderRecord["state"] = "DISPATCHED"): StandardOrderRecord {
  return { orderId, state, providerTaskId: TASK_ID } as unknown as StandardOrderRecord;
}

function view(observedAt: number, revision = 0) {
  return { schemaVersion: 1, revision, observedAt, fulfillment: null, support: null, recovery: null };
}

async function answer(observedAt: number, state = "working") {
  const operations = view(observedAt);
  const signature = await PROVIDER.signMessage({ message: { raw: canonicalHash({
    taskId: TASK_ID, dispatchHash: DISPATCH_HASH, state, operations: operationsSchema.parse(operations),
  }) } });
  return { taskId: TASK_ID, dispatchHash: DISPATCH_HASH, signature, state, operations };
}

function reply(status: number, body: unknown, reuse: boolean): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...(reuse ? { [STATUS_REUSE_HEADER]: "1" } : {}) },
  });
}

interface Harness {
  dispatcher: StandardProviderDispatch;
  queries: Query[];
  persisted: Array<{ operations: unknown; options: unknown }>;
  transitions: string[];
  observation: "stored" | "ignored";
  respond: (query: Query) => Response | Promise<Response>;
}

function harness(): Harness {
  const h = {
    queries: [] as Query[],
    persisted: [] as Array<{ operations: unknown; options: unknown }>,
    transitions: [] as string[],
    observation: "stored",
    respond: (_query: Query): Response | Promise<Response> => new Response(null, { status: 503 }),
  } as Harness;
  h.dispatcher = new StandardProviderDispatch(
    { chainId: 84532 } as never,
    { environment: "testnet", signers: localGatewaySigners(GATEWAY_KEY), dispatchTimeoutMs: 1_000 } as never,
    { resolveDispatch: async () => undefined } as never,
    {
      persistOperations: async (_orderId: string, operations: unknown, _terminal: unknown, options: unknown) => {
        h.persisted.push({ operations, options });
        return h.observation;
      },
      transition: async (value: StandardOrderRecord, state: StandardOrderRecord["state"]) => {
        h.transitions.push(state);
        return { ...value, state };
      },
    } as never,
    async (_listing: StandardListing, _url: string, init: RequestInit) => {
      const query = (JSON.parse(String(init.body)) as { query: Query }).query;
      h.queries.push(query);
      return h.respond(query);
    },
    hash("0"),
    COMMITTED_KEYS_ONLY,
  );
  return h;
}

const lifetime = (query: Query) => query.validBefore - query.issuedAt;
const at = (seconds: number) => vi.setSystemTime(seconds * 1_000);

describe("StatusQueryReuse", () => {
  const query = (validBefore: number) => ({ validBefore } as Query);

  it("reuses a question until less than the renewal margin remains", () => {
    const reuse = new StatusQueryReuse();
    reuse.remember(AUDIENCE, "o", DISPATCH_HASH, query(T0 + REUSABLE_STATUS_QUERY_SECONDS));
    expect(reuse.reusable(AUDIENCE, "o", DISPATCH_HASH, T0)).not.toBeNull();
    expect(reuse.reusable(AUDIENCE, "o", hash("8"), T0)).toBeNull();
    expect(reuse.reusable("other.example", "o", DISPATCH_HASH, T0)).toBeNull();
    const late = T0 + REUSABLE_STATUS_QUERY_SECONDS - STATUS_QUERY_RENEWAL_SECONDS;
    expect(reuse.reusable(AUDIENCE, "o", DISPATCH_HASH, late)).toBeNull();
  });

  it("learns only from the exact header value and forgets an audience's questions", () => {
    const reuse = new StatusQueryReuse();
    reuse.learn(AUDIENCE, "1");
    reuse.learn("other.example", "1");
    expect(reuse.supports(AUDIENCE)).toBe(true);
    reuse.remember(AUDIENCE, "o", DISPATCH_HASH, query(T0 + REUSABLE_STATUS_QUERY_SECONDS));
    reuse.remember("other.example", "o", DISPATCH_HASH, query(T0 + REUSABLE_STATUS_QUERY_SECONDS));
    reuse.learn(AUDIENCE, null);
    expect(reuse.supports(AUDIENCE)).toBe(false);
    expect(reuse.reusable(AUDIENCE, "o", DISPATCH_HASH, T0)).toBeNull();
    expect(reuse.reusable("other.example", "o", DISPATCH_HASH, T0)).not.toBeNull();
    reuse.learn(AUDIENCE, "yes");
    expect(reuse.supports(AUDIENCE)).toBe(false);
  });

  it("keeps at most its bound of questions, dropping the oldest", () => {
    const reuse = new StatusQueryReuse(2);
    for (const id of ["a", "b", "c"]) reuse.remember(AUDIENCE, id, DISPATCH_HASH, query(T0 + REUSABLE_STATUS_QUERY_SECONDS));
    expect(reuse.reusable(AUDIENCE, "a", DISPATCH_HASH, T0)).toBeNull();
    expect(reuse.reusable(AUDIENCE, "b", DISPATCH_HASH, T0)).not.toBeNull();
    expect(reuse.reusable(AUDIENCE, "c", DISPATCH_HASH, T0)).not.toBeNull();
  });
});

describe("dispatch status reads with status reuse", () => {
  beforeEach(() => { vi.useFakeTimers(); at(T0); });
  afterEach(() => { vi.useRealTimers(); });

  it("signs one long-lived question per order once the provider sends the header", async () => {
    const h = harness();
    h.respond = async () => reply(200, await answer(Math.floor(Date.now() / 1_000)), true);
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    expect(lifetime(h.queries[0]!)).toBe(FRESH_STATUS_QUERY_SECONDS);

    at(T0 + 10);
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    expect(lifetime(h.queries[1]!)).toBe(REUSABLE_STATUS_QUERY_SECONDS);

    at(T0 + 20);
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    at(T0 + 86_400);
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    expect(h.queries[2]).toEqual(h.queries[1]);
    expect(h.queries[3]).toEqual(h.queries[1]);
    expect(h.queries[1]!.payload).toEqual({
      orderId: "order-1", dispatchHash: DISPATCH_HASH,
      issuedAt: h.queries[1]!.issuedAt, validBefore: h.queries[1]!.validBefore,
    });

    // Near its expiry the question is signed again, once.
    at(h.queries[1]!.validBefore - STATUS_QUERY_RENEWAL_SECONDS);
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    expect(h.queries[4]!.issuedAt).toBe(h.queries[1]!.validBefore - STATUS_QUERY_RENEWAL_SECONDS);
    expect(h.queries[5]).toEqual(h.queries[4]);
  });

  it("allows a repeated answer only for a long-lived question carrying the header", async () => {
    const h = harness();
    const first = await answer(T0);
    h.respond = () => reply(200, first, true);
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    at(T0 + 3_600);
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    expect(h.persisted.map((entry) => entry.options)).toEqual([
      { reusedAnswerAllowed: false },
      { reusedAnswerAllowed: true },
    ]);
  });

  it("keeps fresh 60-second questions for a provider without the header", async () => {
    const h = harness();
    h.respond = async () => reply(200, await answer(Math.floor(Date.now() / 1_000)), false);
    for (let i = 0; i < 3; i += 1) {
      at(T0 + i * 10);
      await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    }
    expect(h.queries.map(lifetime)).toEqual([60, 60, 60]);
    expect(new Set(h.queries.map((query) => query.signature)).size).toBe(3);
    expect(h.persisted.every((entry) => (entry.options as { reusedAnswerAllowed: boolean }).reusedAnswerAllowed === false))
      .toBe(true);
  });

  it("goes back to fresh questions when an answer drops the header", async () => {
    const h = harness();
    let reuse = true;
    h.respond = async () => reply(200, await answer(Math.floor(Date.now() / 1_000)), reuse);
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    at(T0 + 10);
    reuse = false;
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    at(T0 + 20);
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    expect(h.queries.map(lifetime)).toEqual([60, REUSABLE_STATUS_QUERY_SECONDS, 60]);
  });

  it("retries one refused order once with a fresh question and keeps the others' reuse", async () => {
    const h = harness();
    h.respond = async () => reply(200, await answer(Math.floor(Date.now() / 1_000)), true);
    await h.dispatcher.reconcile(order("order-1"), listing(), DISPATCH_HASH);
    at(T0 + 10);
    await h.dispatcher.reconcile(order("order-1"), listing(), DISPATCH_HASH);
    await h.dispatcher.reconcile(order("order-2"), listing(), DISPATCH_HASH);
    const [order1, order2] = [h.queries[1]!, h.queries[2]!];

    // order-1's long-lived question is refused (an internal error shares the
    // 404); a fresh one is accepted with the header.
    at(T0 + 20);
    h.respond = async (query) => query.payload.orderId === "order-1" && lifetime(query) > FRESH_STATUS_QUERY_SECONDS
      ? reply(404, { error: "dispatch_status_unavailable", reason: "validator" }, false)
      : reply(200, await answer(Math.floor(Date.now() / 1_000)), true);
    await h.dispatcher.reconcile(order("order-1"), listing(), DISPATCH_HASH);
    expect(lifetime(h.queries[3]!)).toBe(REUSABLE_STATUS_QUERY_SECONDS);
    expect(lifetime(h.queries[4]!)).toBe(FRESH_STATUS_QUERY_SECONDS);

    at(T0 + 30);
    h.respond = async () => reply(200, await answer(Math.floor(Date.now() / 1_000)), true);
    await h.dispatcher.reconcile(order("order-2"), listing(), DISPATCH_HASH);
    await h.dispatcher.reconcile(order("order-1"), listing(), DISPATCH_HASH);
    expect(h.queries[5]).toEqual(order2);
    expect(lifetime(h.queries[6]!)).toBe(REUSABLE_STATUS_QUERY_SECONDS);
    expect(h.queries[6]).not.toEqual(order1);
  });

  it("keeps the question and the provider's reuse when the fresh retry fails too", async () => {
    const h = harness();
    h.respond = async () => reply(200, await answer(Math.floor(Date.now() / 1_000)), true);
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    at(T0 + 10);
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    const longLived = h.queries[1]!;

    at(T0 + 20);
    h.respond = () => reply(404, { error: "dispatch_status_unavailable", reason: "validator" }, false);
    await expect(h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH)).rejects.toThrow("PROVIDER_DISPATCH_STATUS_UNAVAILABLE");
    expect(h.queries.slice(2).map(lifetime)).toEqual([REUSABLE_STATUS_QUERY_SECONDS, FRESH_STATUS_QUERY_SECONDS]);

    at(T0 + 30);
    h.respond = async () => reply(200, await answer(Math.floor(Date.now() / 1_000)), true);
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    expect(h.queries[4]).toEqual(longLived);
  });

  it("forgets reuse when a long-lived question gets an answer without the header", async () => {
    const h = harness();
    h.respond = async () => reply(200, await answer(Math.floor(Date.now() / 1_000)), true);
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    at(T0 + 10);
    h.respond = async () => reply(200, await answer(T0 - 600), false);
    await expect(h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH)).resolves.toBeDefined();
    expect(h.persisted.at(-1)?.options).toEqual({ reusedAnswerAllowed: false });
    at(T0 + 20);
    h.respond = async () => reply(200, await answer(Math.floor(Date.now() / 1_000)), false);
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    expect(h.queries.map(lifetime)).toEqual([60, REUSABLE_STATUS_QUERY_SECONDS, 60]);
  });

  it("moves no order between DISPATCHED and INPUT_REQUIRED on an ignored older observation", async () => {
    const h = harness();
    h.observation = "ignored";
    h.respond = async () => reply(200, await answer(Math.floor(Date.now() / 1_000), "input-required"), true);
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    h.respond = async () => reply(200, await answer(Math.floor(Date.now() / 1_000), "working"), true);
    await h.dispatcher.reconcile(order("order-1", "INPUT_REQUIRED"), listing(), DISPATCH_HASH);
    expect(h.transitions).toEqual([]);
    h.observation = "stored";
    await h.dispatcher.reconcile(order("order-1", "INPUT_REQUIRED"), listing(), DISPATCH_HASH);
    expect(h.transitions).toEqual(["DISPATCHED"]);
  });

  it("asks again at once with a fresh question when a long-lived one is refused", async () => {
    for (const refusal of [
      () => reply(404, { error: "dispatch_status_unavailable", reason: "envelope_lifetime" }, false),
      () => reply(401, { error: "dispatch_status_rejected" }, false),
      () => reply(400, { error: "dispatch_status_rejected" }, false),
    ]) {
      vi.setSystemTime(T0 * 1_000);
      const h = harness();
      h.respond = async () => reply(200, await answer(Math.floor(Date.now() / 1_000)), true);
      await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
      at(T0 + 10);
      h.respond = async (query) => lifetime(query) > FRESH_STATUS_QUERY_SECONDS
        ? refusal()
        : reply(200, await answer(Math.floor(Date.now() / 1_000)), false);
      await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
      expect(h.queries.map(lifetime)).toEqual([60, REUSABLE_STATUS_QUERY_SECONDS, 60]);
      at(T0 + 20);
      await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
      expect(h.queries.map(lifetime)).toEqual([60, REUSABLE_STATUS_QUERY_SECONDS, 60, 60]);
    }
  });

  it("does not retry a long-lived question on a no-claim answer, a conflict, a rate limit or an outage", async () => {
    for (const [response, outcome] of [
      [() => reply(404, { error: "dispatch_status_unavailable", reason: "outcome_policy" }, false), "noClaim"],
      [() => reply(409, { error: "dispatch_conflict" }, false), "error"],
      [() => reply(429, { error: "rate_limit_exceeded" }, false), "error"],
      [() => new Response(null, { status: 503 }), "error"],
    ] as const) {
      vi.setSystemTime(T0 * 1_000);
      const h = harness();
      h.respond = async () => reply(200, await answer(Math.floor(Date.now() / 1_000)), true);
      await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
      at(T0 + 10);
      h.respond = response;
      const result = await h.dispatcher.heldDispatch("order-1", listing(), DISPATCH_HASH)
        .then((value) => ({ value }), (error: unknown) => ({ error }));
      if (outcome === "noClaim") expect(result).toEqual({ value: null });
      else expect(result).toHaveProperty("error");
      expect(h.queries.map(lifetime)).toEqual([60, REUSABLE_STATUS_QUERY_SECONDS]);
    }
  });

  it("keeps questions apart per provider audience", async () => {
    const h = harness();
    h.respond = async (query) => reply(200, await answer(Math.floor(Date.now() / 1_000)), query.audience === AUDIENCE);
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    await h.dispatcher.reconcile(order(), listing("other.example"), DISPATCH_HASH);
    at(T0 + 10);
    await h.dispatcher.reconcile(order(), listing(), DISPATCH_HASH);
    await h.dispatcher.reconcile(order(), listing("other.example"), DISPATCH_HASH);
    expect(h.queries.map((query) => [query.audience, lifetime(query)])).toEqual([
      [AUDIENCE, 60], ["other.example", 60], [AUDIENCE, REUSABLE_STATUS_QUERY_SECONDS], ["other.example", 60],
    ]);
  });
});

describe("operations observations under status reuse", () => {
  it("accepts an old observation only for a repeated answer, never one from the future", () => {
    const now = T0;
    expect(() => observeOperations(view(now - 301), now)).toThrow("provider_operations_observation_stale");
    expect(observeOperations(view(now - 301), now, { reusedAnswerAllowed: true }).operations.observedAt).toBe(now - 301);
    expect(observeOperations(view(now - 30 * 86_400), now, { reusedAnswerAllowed: true }).operations.observedAt)
      .toBe(now - 30 * 86_400);
    expect(() => observeOperations(view(now + 31), now, { reusedAnswerAllowed: true }))
      .toThrow("provider_operations_observation_stale");
  });

  it("measures a wait's liveness from the later of observedAt and the last verified read", () => {
    const now = T0;
    const waiting = { ...view(now - 3_600), fulfillment: {
      phase: "dns_pending", reasons: [], pendingSince: now - 7_200, lastCheckedAt: now - 3_600,
      nextCheckAt: now + 60, missingRecords: [], accumulatedWaitSeconds: 3_600,
    } } as never;
    expect(fulfillmentClock(waiting, true, now, 0)).toMatchObject({ waiting: true, stale: true });
    expect(fulfillmentClock(waiting, true, now, 0, now - 10)).toMatchObject({ waiting: true, stale: false });
    expect(fulfillmentClock(waiting, true, now, 0, now - 601)).toMatchObject({ waiting: true, stale: true });
  });
});
