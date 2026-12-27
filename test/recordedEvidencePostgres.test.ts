import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Hex } from "viem";
import { createPool, runMigrations, type Pool } from "../src/db/pool.js";
import { canonicalHash } from "../src/standardRail/canonical.js";
import type { ReleaseEvidenceResult } from "../src/standardRail/evidence.js";
import { StandardRailJournal } from "../src/standardRail/journal.js";
import { StandardRailService } from "../src/standardRail/service.js";
import type { StandardOrderRecord } from "../src/standardRail/types.js";
vi.mock("../src/standardRail/reputationOrders.js", () => ({
  buildReputationRegistration: async ({ releaseEvidenceHash }: { releaseEvidenceHash: string }) => ({ releaseEvidenceHash }),
}));

// A paid order whose first attempt recorded its release proof and stopped
// before RELEASE_FINAL, against the migrated schema: one proof per chain event.
const databaseUrl = process.env.DATABASE_URL_TEST ??
  "postgresql://postgres:password@localhost:5433/daski_gateway_test";
const CHAIN_ID = 84_532;
const LISTING = { deadlinePolicy: { settlementEvidenceSeconds: 900, releaseEvidenceSeconds: 900 } };
const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;

/** One release event's proof, worded by the endpoint and version that observed it. */
function release(orderId: string, source: string, change: { blockHash?: Hex; providerNetAmount?: bigint } = {}): ReleaseEvidenceResult {
  const blockHash = change.blockHash ?? word(101), providerNetAmount = change.providerNetAmount ?? 90n;
  const canonicalEvidence = { kind: "release", orderId, observations: [{ observation: { source, blockHash },
    allocation: { providerNetAmount: providerNetAmount.toString(), daskiCommissionAmount: "10", releaseSequence: "8" } }] };
  return { transactionHash: word(0xee), blockNumber: 101n, blockHash, transactionIndex: 3, logIndex: 4,
    evidenceHash: canonicalHash(canonicalEvidence), canonicalEvidence, sources: [source],
    providerNetAmount, daskiCommissionAmount: 10n, releaseSequence: 8n };
}

describe("a chain event proven again for the same order (postgres)", () => {
  const schema = `recorded_evidence_${randomUUID().replaceAll("-", "")}`;
  let bootstrap: Pool, pool: Pool, journal: StandardRailJournal, orders = 0;

  beforeAll(async () => {
    bootstrap = createPool({ connectionString: databaseUrl, max: 1 });
    await bootstrap.query(`CREATE SCHEMA "${schema}"`);
    pool = createPool({ connectionString: databaseUrl, searchPath: `${schema},public`, max: 4 });
    await runMigrations(pool);
    journal = new StandardRailJournal(pool);
  });
  afterAll(async () => {
    await pool?.end();
    await bootstrap.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await bootstrap.end();
  });

  async function order(): Promise<string> {
    const n = ++orders, id = `ord_${randomUUID()}`, bytes = (salt: number) => Buffer.alloc(32, n * 16 + salt);
    await pool.query(`INSERT INTO standard_orders (
      order_id,order_key,order_handle,handle_hash,state,provider_agent_id,outcome_id,binding_profile,
      listing_manifest_hash,provider_offer_hash,canonical_listing,quote_hash,canonical_quote,canonical_request_hash,
      canonical_request,order_nonce,intent_id,authorization_key,payment_payload_hash,payer,gross_amount,
      rail_epoch,listing_epoch,expires_at)
      VALUES ($1,$2,$3,$4,'DEPOSIT_FINAL','7','audit','recipe-bound-v2',$5,$6,'{}',$7,'{}',$8,'{}',$9,$10,$11,$12,$13,100,1,1,
        now()+interval '1 hour')`,
    [id, bytes(1), `handle-${n}`, bytes(2), bytes(3), bytes(4), bytes(5), bytes(6), bytes(7), `int_${randomUUID()}`,
      bytes(8), bytes(9), `0x${"33".repeat(20)}`]);
    return id;
  }
  const rows = async (id: string) => (await pool.query<{ hash: string }>(
    "SELECT encode(evidence_hash,'hex') AS hash FROM standard_chain_evidence WHERE order_id=$1", [id])).rows.map(row => `0x${row.hash}`);

  it("continues with the proof on record", async () => {
    const id = await order(), first = release(id, "rpc-a"), again = release(id, "rpc-b");
    expect(again.evidenceHash).not.toBe(first.evidenceHash);
    expect(await journal.recordEvidence(id, "release", first, CHAIN_ID)).toEqual(first);
    expect(await journal.recordEvidence(id, "release", again, CHAIN_ID)).toEqual(first);
    expect(await journal.recordEvidence(id, "release", first, CHAIN_ID)).toEqual(first);
    expect(await rows(id)).toEqual([first.evidenceHash]);
  });

  it("refuses a proof that disagrees with the one on record", async () => {
    const id = await order(), first = release(id, "rpc-a", { providerNetAmount: 89n });
    await journal.recordEvidence(id, "release", first, CHAIN_ID);
    await expect(journal.recordEvidence(id, "release", release(id, "rpc-b"), CHAIN_ID)).rejects.toThrow("RECORDED_CHAIN_EVIDENCE_DISAGREES");
    await expect(journal.recordEvidence(id, "release", release(id, "rpc-b", { providerNetAmount: 89n, blockHash: word(999) }), CHAIN_ID))
      .rejects.toThrow("RECORDED_CHAIN_EVIDENCE_DISAGREES");
    expect(await rows(id)).toEqual([first.evidenceHash]);
  });

  it("finishes the order with the recorded proof's hash everywhere", async () => {
    const id = await order(), first = release(id, "rpc-a"), again = release(id, "rpc-b");
    const canonicalEvidence = { kind: "deposit", orderId: id };
    const deposit = { transactionHash: word(0xd0 + orders), blockNumber: 100n, blockHash: word(100), transactionIndex: 1, logIndex: 1,
      evidenceHash: canonicalHash(canonicalEvidence), canonicalEvidence, sources: ["rpc-a"] };
    await journal.recordEvidence(id, "deposit", deposit, CHAIN_ID);
    await journal.recordEvidence(id, "release", first, CHAIN_ID);
    const paid = { orderId: id, orderKey: word(1), state: "DEPOSIT_FINAL", canonicalRequest: {}, listing: LISTING, updatedAt: new Date() } as unknown as StandardOrderRecord;
    const transition = vi.fn(async (value: StandardOrderRecord, state: string, _reason: string, changes: object, _work: object) =>
      ({ ...value, state, ...changes }) as StandardOrderRecord);
    const dispatch = vi.fn(async (..._args: unknown[]) => undefined);
    const service = Object.assign(Object.create(StandardRailService.prototype), {
      appConfig: { chainId: CHAIN_ID }, railConfig: {}, journal, dispatch,
      store: { findById: async () => paid, transition },
      assertRailFence: async () => undefined,
      evidence: { releaseAndProve: async () => again },
    }) as { resumePaidOrder(order: StandardOrderRecord): Promise<void> };
    await service.resumePaidOrder(paid);
    expect(transition).toHaveBeenCalledOnce();
    expect(transition.mock.calls[0]).toMatchObject([{ orderId: id }, "RELEASE_FINAL", "release_evidence_recovered",
      { releaseEvidenceHash: first.evidenceHash }, { releaseEvidenceHash: first.evidenceHash }]);
    expect(dispatch.mock.calls[0]![4]).toMatchObject({ release: { evidenceHash: first.evidenceHash } });
  });

  it("accepts a recovered deposit under the recorded proof's hash", async () => {
    const id = await order();
    const deposit = (source: string) => {
      const canonicalEvidence = { kind: "deposit", orderId: id, observations: [{ source }] };
      return { transactionHash: word(0xd0 + orders), blockNumber: 100n, blockHash: word(100), transactionIndex: 1, logIndex: 1,
        evidenceHash: canonicalHash(canonicalEvidence), canonicalEvidence, sources: [source] };
    };
    const first = deposit("rpc-a"), again = deposit("rpc-b");
    await journal.recordEvidence(id, "deposit", first, CHAIN_ID);
    const paid = { orderId: id, state: "FACILITATOR_CONFIRMED", settlementTxHash: first.transactionHash, listing: LISTING,
      updatedAt: new Date() } as unknown as StandardOrderRecord;
    const transition = vi.fn(async (value: StandardOrderRecord, state: string, _reason: string, changes: object) =>
      ({ ...value, state, ...changes }) as StandardOrderRecord);
    const releaseAndProve = vi.fn(async (_args: { deposit: unknown }) => { throw new Error("stop-before-release"); });
    const service = Object.assign(Object.create(StandardRailService.prototype), {
      appConfig: { chainId: CHAIN_ID }, railConfig: {}, journal,
      store: { findById: async () => paid, transition },
      assertRailFence: async () => undefined, paymentNonce: () => word(5),
      evidence: { proveDeposit: async () => again, releaseAndProve },
    }) as { resumePaidOrder(order: StandardOrderRecord): Promise<void> };
    await expect(service.resumePaidOrder(paid)).rejects.toThrow("stop-before-release");
    expect(transition.mock.calls[0]).toMatchObject([{ orderId: id }, "DEPOSIT_FINAL", "deposit_evidence_recovered",
      { depositEvidenceHash: first.evidenceHash }]);
    expect(releaseAndProve.mock.calls[0]![0].deposit).toEqual(first);
  });
});
