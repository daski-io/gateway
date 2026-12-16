import { randomUUID } from "node:crypto";
import { localGatewaySigners } from "../src/standardRail/signer.js";
import { describe, expect, it, vi } from "vitest";
import { createPool, runMigrations, type Pool } from "../src/db/pool.js";
import { TransactionNotFoundError, TransactionReceiptNotFoundError, keccak256, parseTransaction, type Hex } from "viem";
import { base } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { StandardReputationWorker } from "../src/standardRail/reputationWorker.js";
import type { RegisterIntent } from "../src/standardRail/reputationOperation.js";
import { canonicalHash } from "../src/standardRail/canonical.js";
import { StandardRailOperator } from "../src/standardRail/operator.js";
import { StandardRailJournal } from "../src/standardRail/journal.js";
import { StandardRailStore } from "../src/standardRail/store.js";
import { assertTransition, isTerminalState } from "../src/standardRail/stateMachine.js";
import type { FinalityTag } from "../src/util/finalityTag.js";

const databaseUrl = process.env.DATABASE_URL_TEST ?? "postgresql://postgres:password@localhost:5433/daski_gateway_test";
const orderId = "ord_12345678-1234-4123-8123-123456789abc";
async function fixture(work: (pool: Pool) => Promise<void>) {
  const schema = `operator_recovery_${randomUUID().replaceAll("-", "")}`;
  const bootstrap = createPool({ connectionString: databaseUrl, max: 1 });
  await bootstrap.query(`CREATE SCHEMA "${schema}"`);
  const pool = createPool({ connectionString: databaseUrl, searchPath: `${schema},public`, max: 4 });
  try {
    // Existing failed orders survive expansion unchanged, including old claims.
    await runMigrations(pool, { through: "047_binding_profiles_current.sql" });
    await pool.query(`INSERT INTO standard_orders (
      order_id,order_key,order_handle,handle_hash,state,provider_agent_id,outcome_id,
      binding_profile,listing_manifest_hash,provider_offer_hash,canonical_listing,quote_hash,
      canonical_quote,canonical_request_hash,canonical_request,order_nonce,intent_id,gross_amount,
      rail_epoch,listing_epoch,version,lease_fence,expires_at,updated_at)
      VALUES ($1,$2,'handle-1',$2,'PROVIDER_FAILED','7','outcome','recipe-bound-v2',$2,$2,'{}',$2,
        '{}',$2,'{}',$2,'int_12345678-1234-4123-8123-123456789abc',1000000,1,1,7,2,now(),now())`,
      [orderId, Buffer.alloc(32, 1)]);
    await pool.query(`INSERT INTO standard_dispatch_claims
      (order_id,dispatch_nonce,dispatch_hash,request_hash,invocation_state,canonical_dispatch,canonical_request)
      VALUES ($1,$2,$2,$2,'invoked','{"old":true}','{}')`, [orderId, Buffer.alloc(32, 2)]);
    await runMigrations(pool);
    expect((await pool.query("SELECT canonical_dispatch FROM standard_dispatch_claims")).rows[0].canonical_dispatch).toEqual({ old: true });
    await work(pool);
  } finally {
    await pool.end(); await bootstrap.query(`DROP SCHEMA "${schema}" CASCADE`); await bootstrap.end();
  }
}
async function release(pool: Pool) {
  await pool.query(`INSERT INTO standard_chain_evidence
    (evidence_hash,order_id,evidence_kind,chain_id,block_number,block_hash,transaction_hash,
     transaction_index,log_index,source_fingerprints,canonical_evidence,observed_at)
    VALUES ($1,$2,'release',8453,1,'block','tx',0,0,'[]','{}',now()-interval '2 hours')`,
    [Buffer.alloc(32, 3), orderId]);
}
async function operation(pool: Pool, state: string, reason: string | null = null) {
  const id = randomUUID();
  await pool.query(`INSERT INTO standard_reputation_operations
    (operation_id,order_id,kind,logical_key,intent_hash,canonical_intent,state,next_attempt_at,last_error_class,attempts)
    VALUES ($1,$2,'register',$3,$3,'{}',$4,now()+interval '1 day',$5,4)`,
    [id, orderId, Buffer.from(randomUUID().replaceAll("-", "").repeat(2), "hex"), state, reason]);
  return id;
}
async function transaction(pool: Pool, operationId: string, state: string) {
  const result = await pool.query(`INSERT INTO standard_reputation_transactions
    (operation_id,chain_id,relayer_address,nonce,destination,value,intent_hash,calldata_hash,
     encrypted_raw_transaction,transaction_hash,state)
    VALUES ($1,8453,'relayer',1,'destination',0,$2,$2,$2,$3,$4) RETURNING transaction_id`,
    [operationId, Buffer.alloc(32, 4), `0x${"55".repeat(32)}`, state]);
  return result.rows[0].transaction_id;
}

describe("operator and dispatch recovery (postgres)", () => {
  it("revives a released failed order once under concurrent requests and audits the old claim", async () => fixture(async (pool) => {
    await release(pool);
    const operator = new StandardRailOperator(pool);
    const results = await Promise.allSettled([operator.redispatch(orderId), operator.redispatch(orderId)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const changed = (await pool.query("SELECT state,version,lease_fence FROM standard_orders")).rows[0];
    expect(changed).toMatchObject({ state: "RELEASE_FINAL", version: "8", lease_fence: "3" });
    expect((await pool.query("SELECT reason_code FROM standard_order_transitions")).rows).toEqual([{ reason_code: "operator_redispatch" }]);
    const audit = (await pool.query("SELECT * FROM standard_operator_actions")).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].details.previousClaim.canonical_dispatch).toEqual({ old: true });
    expect((await pool.query("SELECT * FROM standard_dispatch_claims")).rows).toHaveLength(0);
    const recovery = await new StandardRailJournal(pool).dispatchRecovery(orderId);
    expect(recovery.claim_id).toBe(audit[0].details.claimId);
    expect(Date.now() - recovery.started_at.getTime()).toBeLessThan(5000);
    expect(isTerminalState("PROVIDER_FAILED")).toBe(true);
    expect(() => assertTransition("PROVIDER_FAILED", "DISPATCHED")).not.toThrow();
  }), 60_000);

  it("refuses missing evidence, a provider task, a resolved claim, a live driver and other states without mutation", async () => fixture(async (pool) => {
    const operator = new StandardRailOperator(pool);
    await expect(operator.redispatch(orderId)).rejects.toThrow("release_evidence_missing");
    await release(pool);
    await pool.query("UPDATE standard_orders SET provider_task_id='task'");
    await expect(operator.redispatch(orderId)).rejects.toThrow("order_not_failed_by_deadline");
    await pool.query("UPDATE standard_orders SET provider_task_id=NULL");
    await pool.query("UPDATE standard_dispatch_claims SET resolved_at=now()");
    await expect(operator.redispatch(orderId)).rejects.toThrow("dispatch_claim_resolved");
    await pool.query("UPDATE standard_dispatch_claims SET resolved_at=NULL");
    await pool.query("UPDATE standard_orders SET lease_until=now()+interval '1 minute'");
    await expect(operator.redispatch(orderId)).rejects.toThrow("order_driver_active");
    await pool.query("UPDATE standard_orders SET state='DISPATCHED',lease_until=NULL");
    await expect(operator.redispatch(orderId)).rejects.toThrow("order_not_provider_failed");
    expect((await pool.query("SELECT * FROM standard_operator_actions")).rows).toHaveLength(0);
  }), 60_000);

  it("records refusal reasons and caps durable backoff at 60 seconds", async () => fixture(async (pool) => {
    await release(pool);
    const journal = new StandardRailJournal(pool);
    const recovery = await journal.dispatchRecovery(orderId);
    expect(Date.now() - recovery.started_at.getTime()).toBeGreaterThan(7100_000);
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      await pool.query("UPDATE standard_dispatch_recovery SET retry_pending=false");
      await journal.recordDispatchRefusal(orderId, `0x${"02".repeat(32)}`, 409, { code: "NOT_READY" });
      const row = (await pool.query("SELECT retry_pending,round(extract(epoch FROM next_attempt_at-now()))::int AS delay FROM standard_dispatch_recovery")).rows[0];
      expect(row.retry_pending).toBe(true); delays.push(row.delay);
    }
    expect(delays).toEqual([10,20,40,60,60,60]);
    expect((await pool.query("SELECT http_status,reason FROM standard_dispatch_refusals")).rows).toEqual(
      Array.from({ length: 6 }, () => ({ http_status: 409, reason: { code: "NOT_READY" } })),
    );
    // Ordinary transition calls cannot use the operator-only edge.
    const store = new StandardRailStore(pool);
    await expect(store.transition((await store.findById(orderId))!, "RELEASE_FINAL", "operator_redispatch"))
      .rejects.toThrow("OPERATOR_REDISPATCH_REQUIRED");
  }), 60_000);

  it("brings pending work forward and replaces only a nonce-conflicted unsendable transaction", async () => fixture(async (pool) => {
    const operator = new StandardRailOperator(pool);
    const pending = await operation(pool, "pending");
    await expect(operator.retryReputation(pending)).resolves.toMatchObject({ state: "pending" });
    expect((await pool.query("SELECT next_attempt_at<=now() AS due,attempts FROM standard_reputation_operations WHERE operation_id=$1", [pending])).rows[0]).toEqual({ due: true, attempts: 4 });
    const conflicted = await operation(pool, "operator_attention", "nonce_conflict");
    const tx = await transaction(pool, conflicted, "prepared");
    await operator.retryReputation(conflicted);
    expect((await pool.query("SELECT state FROM standard_reputation_transactions WHERE transaction_id=$1", [tx])).rows[0].state).toBe("failed");
    expect((await pool.query("SELECT state,attempts FROM standard_reputation_operations WHERE operation_id=$1", [conflicted])).rows[0]).toEqual({ state: "pending", attempts: 0 });
    const alreadyFailed = await operation(pool, "operator_attention", "nonce_conflict");
    await expect(operator.retryReputation(alreadyFailed)).resolves.toMatchObject({ state: "pending" });
    for (const state of ["broadcast", "final", "aborted_unattested", "blocked_parent_aborted", "operator_attention"]) {
      await expect(operator.retryReputation(await operation(pool, state, "balance_fee"))).rejects.toThrow("operation_not_retryable");
    }
    const unsafe = await operation(pool, "pending");
    await transaction(pool, unsafe, "broadcast");
    await expect(operator.retryReputation(unsafe)).rejects.toThrow("transaction_broadcast_or_final");
    expect((await pool.query("SELECT * FROM standard_operator_actions")).rows).toHaveLength(3);
  }), 60_000);
});

function registrationIntent(validBefore: number): RegisterIntent {
  const hash = `0x${"11".repeat(32)}` as Hex;
  const address = `0x${"22".repeat(20)}` as Hex;
  return { operation: "register-order", signature: `0x${"00".repeat(65)}`, permit: {
    orderKey: hash, authorizationKey: hash, providerAgentId: "7", serviceId: hash,
    payer: address, providerOwner: address, providerAgentWallet: address, providerPayee: address,
    identityRegistry: address, providerRegistry: address, serviceRegistry: address,
    blockNumber: "1", blockHash: hash, canonicalToken: address, grossAmount: "100",
    paidAt: "1", providerIdentitySnapshotHash: hash, listingManifestHash: hash,
    releaseEvidenceHash: hash, reputationEligible: true, validBefore: String(validBefore),
  } };
}
async function setIntent(pool: Pool, id: string, deadline: number) {
  const intent = registrationIntent(deadline);
  await pool.query("UPDATE standard_reputation_operations SET canonical_intent=$2,intent_hash=$3 WHERE operation_id=$1",
    [id, intent, Buffer.from(canonicalHash(intent).slice(2), "hex")]);
}
function reputationWorker(pool: Pool, finalityTag: FinalityTag = "finalized") {
  const worker = new StandardReputationWorker(pool, {
    signers: localGatewaySigners(`0x${"11".repeat(32)}`),
    reputationContract: `0x${"22".repeat(20)}`,
    evidenceRpcUrls: ["https://rpc.example.test"], encryptionKey: Buffer.alloc(32, 1),
    recoveryIntervalMs: 10_000, finalityConfirmations: 1, finalityTag,
    reputationPermitTtlSeconds: 900, reputationRegisterGasLimit: 1_500_000n, reputationConfirmationGasLimit: 500_000n,
    reputationMaxFeePerGasWei: 3_000_000_000n, reputationMaxPriorityFeePerGasWei: 1_000_000_000n,
    reputationRetryDelaysSeconds: [10, 20, 40, 60],
  } as never, base);
  const rpc = {
    getTransactionReceipt: vi.fn(async (_args: unknown): Promise<unknown> => {
      throw new TransactionReceiptNotFoundError({ hash: `0x${"55".repeat(32)}` });
    }),
    getTransaction: vi.fn(async (_args: unknown): Promise<unknown> => {
      throw new TransactionNotFoundError({ hash: `0x${"55".repeat(32)}` });
    }),
    getTransactionCount: vi.fn(async (_args?: unknown) => 1),
    getBalance: vi.fn(async () => 10n ** 16n),
    getBlockNumber: vi.fn(async () => 100n),
    getBlock: vi.fn(async () => ({ hash: "block", timestamp: BigInt(Math.floor(Date.now() / 1000) - 10) })),
  };
  const send = vi.fn(async ({ serializedTransaction }: { serializedTransaction: Hex }) => keccak256(serializedTransaction));
  Object.assign(worker, { evidenceClients: [{ host: "rpc.example.test", client: rpc }], broadcastClient: { sendRawTransaction: send } });
  return { worker, rpc, send, operator: new StandardRailOperator(pool, (id) => worker.reconcileForRetry(id)) };
}

describe("reputation retry chain reconciliation (postgres)", () => {
  it("retires an unknown broadcast after one interval and re-prepares with a fresh permit and current fees", async () => fixture(async (pool) => {
    const id = await operation(pool, "pending", "balance_fee");
    await setIntent(pool, id, Math.floor(Date.now() / 1000) + 600);
    const tx = await transaction(pool, id, "broadcast");
    const { operator, worker, send } = reputationWorker(pool);
    await pool.query("UPDATE standard_reputation_transactions SET updated_at=now()-interval '11 seconds'");
    await operator.retryReputation(id);
    expect((await pool.query("SELECT state FROM standard_reputation_transactions WHERE transaction_id=$1", [tx])).rows[0].state).toBe("failed");
    expect(send).not.toHaveBeenCalled();
    // Expire the permit before the next worker tick: preparation must refresh it.
    await setIntent(pool, id, Math.floor(Date.now() / 1000) - 3600);
    await (worker as unknown as { runBatch(): Promise<void> }).runBatch();
    expect(send).toHaveBeenCalledOnce();
    const signed = parseTransaction(send.mock.calls[0]![0].serializedTransaction);
    expect(signed).toMatchObject({ nonce: 1, gas: 1_500_000n, maxFeePerGas: 3_000_000_000n });
    const op = (await pool.query("SELECT * FROM standard_reputation_operations WHERE operation_id=$1", [id])).rows[0];
    expect(Number(op.canonical_intent.permit.validBefore)).toBeGreaterThan(Date.now() / 1000 + 800);
    expect(op.intent_predecessors).toHaveLength(1);
    expect((await pool.query("SELECT state FROM standard_reputation_transactions WHERE operation_id=$1 ORDER BY created_at", [id])).rows).toEqual([{ state: "failed" }, { state: "broadcast" }]);
  }), 60_000);

  it("keeps recent, chain-visible and RPC-uncertain broadcasts protected from retry", async () => fixture(async (pool) => {
    const id = await operation(pool, "pending", "balance_fee");
    await setIntent(pool, id, Math.floor(Date.now() / 1000) + 600);
    await transaction(pool, id, "broadcast");
    const { operator, rpc, send } = reputationWorker(pool);
    await expect(operator.retryReputation(id)).rejects.toThrow("transaction_broadcast_or_final");
    await pool.query("UPDATE standard_reputation_transactions SET updated_at=now()-interval '11 seconds'");
    rpc.getTransaction.mockResolvedValue({ hash: `0x${"55".repeat(32)}` });
    await expect(operator.retryReputation(id)).rejects.toThrow("operation_not_retryable:broadcast");
    rpc.getTransaction.mockRejectedValue(new Error("RPC unavailable"));
    await expect(operator.retryReputation(id)).rejects.toThrow();
    expect((await pool.query("SELECT state FROM standard_reputation_transactions")).rows).toEqual([{ state: "broadcast" }]);
    expect(send).not.toHaveBeenCalled();
    expect((await pool.query("SELECT * FROM standard_operator_actions")).rows).toHaveLength(0);
  }), 60_000);

  it("reads the nonce floor at the configured tag before the receipt, so its own transaction mined in between is no replacement", async () => fixture(async (pool) => {
    const id = await operation(pool, "pending", "balance_fee");
    const tx = await transaction(pool, id, "broadcast");
    const { worker, rpc } = reputationWorker(pool, "latest");
    const reconcile = vi.spyOn(worker as unknown as { reconcile(): Promise<void> }, "reconcile").mockResolvedValue();
    const resolve = async () => {
      const operationRow = (await pool.query("SELECT * FROM standard_reputation_operations WHERE operation_id=$1", [id])).rows[0];
      const transactionRow = (await pool.query("SELECT * FROM standard_reputation_transactions WHERE transaction_id=$1", [tx])).rows[0];
      await (worker as unknown as { resolveNonceConflict(o: unknown, t: unknown): Promise<void> })
        .resolveNonceConflict(operationRow, transactionRow);
    };
    // Nonce 1 is mined while the check runs: the floor read at latest already counts it.
    let mined = false;
    rpc.getTransactionCount.mockImplementation(async () => { mined = true; return 2; });
    rpc.getTransactionReceipt.mockImplementation(async () => {
      if (!mined) throw new TransactionReceiptNotFoundError({ hash: `0x${"55".repeat(32)}` });
      return { blockNumber: 100n, blockHash: "block", status: "success" };
    });
    await resolve();
    expect(rpc.getTransactionCount).toHaveBeenCalledWith(expect.objectContaining({ blockTag: "latest" }));
    expect(reconcile).toHaveBeenCalledOnce();
    expect((await pool.query("SELECT state FROM standard_reputation_transactions WHERE transaction_id=$1", [tx])).rows[0].state).toBe("broadcast");
    expect((await pool.query("SELECT state,last_error_class FROM standard_reputation_operations WHERE operation_id=$1", [id])).rows[0])
      .toEqual({ state: "pending", last_error_class: "balance_fee" });
    // A floor past the nonce and still no receipt afterwards: replaced.
    mined = false;
    rpc.getTransactionCount.mockImplementation(async () => 2);
    await resolve();
    expect(reconcile).toHaveBeenCalledOnce();
    expect((await pool.query("SELECT state FROM standard_reputation_transactions WHERE transaction_id=$1", [tx])).rows[0].state).toBe("failed");
    expect((await pool.query("SELECT state,last_error_class FROM standard_reputation_operations WHERE operation_id=$1", [id])).rows[0])
      .toEqual({ state: "operator_attention", last_error_class: "nonce_conflict" });
  }), 60_000);

  it("never resends an expired prepared permit and refreshes it on the following tick", async () => fixture(async (pool) => {
    const id = await operation(pool, "pending", "balance_fee");
    await setIntent(pool, id, Math.floor(Date.now() / 1000) - 3600);
    await transaction(pool, id, "prepared");
    await pool.query("UPDATE standard_reputation_operations SET next_attempt_at=now()");
    const { worker, send } = reputationWorker(pool);
    // process one due operation, then allow the next tick to re-prepare it.
    const op = (await pool.query("SELECT * FROM standard_reputation_operations WHERE operation_id=$1", [id])).rows[0];
    await (worker as unknown as { process(op: unknown): Promise<void> }).process(op);
    expect(send).not.toHaveBeenCalled();
    expect((await pool.query("SELECT state FROM standard_reputation_transactions")).rows).toEqual([{ state: "failed" }]);
    await (worker as unknown as { runBatch(): Promise<void> }).runBatch();
    expect(send).toHaveBeenCalledOnce();
  }), 60_000);

  it("admits legacy contract rejections only when the receipt block proves permit expiry", async () => fixture(async (pool) => {
    const id = await operation(pool, "operator_attention", "contract_rejection");
    await setIntent(pool, id, Math.floor(Date.now() / 1000) - 3600);
    await transaction(pool, id, "failed");
    const { operator, rpc, send } = reputationWorker(pool);
    rpc.getTransactionReceipt.mockResolvedValue({ blockNumber: 100n, blockHash: "block", status: "reverted" });
    // An old proof cannot authorize retry after its receipt disappears.
    await pool.query("UPDATE standard_reputation_operations SET result=$2 WHERE operation_id=$1",
      [id, { rejectionReason: "permit_expired" }]);
    rpc.getTransactionReceipt.mockRejectedValueOnce(new TransactionReceiptNotFoundError({ hash: `0x${"55".repeat(32)}` }));
    await expect(operator.retryReputation(id)).rejects.toThrow("operation_not_retryable:operator_attention");
    // Expired today, but still valid when mined: must not be called an expiry.
    rpc.getBlock.mockResolvedValueOnce({ hash: "block", timestamp: BigInt(Math.floor(Date.now() / 1000) - 7200) });
    await expect(operator.retryReputation(id)).rejects.toThrow("operation_not_retryable:operator_attention");
    await expect(operator.retryReputation(id)).resolves.toEqual({ operationId: id, state: "pending" });
    const op = (await pool.query("SELECT * FROM standard_reputation_operations WHERE operation_id=$1", [id])).rows[0];
    expect(op.attempts).toBe(0);
    expect(op.result.rejectionReason).toBe("permit_expired");
    expect((await pool.query("SELECT * FROM standard_operator_actions")).rows).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
  }), 60_000);
});


// On the sandbox (2026-12-16) a gas shortfall left a registration's signed
// transaction unsent at the signer's next nonce, in an eight-hour backoff, and
// every later write from the signer waited behind it.
describe("signer nonce gaps (postgres)", () => {
  const relayer = privateKeyToAccount(`0x${"11".repeat(32)}`).address.toLowerCase();
  async function held(pool: Pool, operationId: string, state: string, nonce: number) {
    await pool.query(`INSERT INTO standard_reputation_transactions
      (operation_id,chain_id,relayer_address,nonce,destination,value,intent_hash,calldata_hash,
       encrypted_raw_transaction,transaction_hash,state)
      VALUES ($1,8453,$2,$3,'destination',0,$4,$4,$4,$5,$6)`,
      [operationId, relayer, nonce, Buffer.alloc(32, 4), `0x${String(nonce).padStart(2, "0").repeat(32)}`, state]);
  }
  const due = async (pool: Pool, id: string) => (await pool.query(
    "SELECT next_attempt_at<=now() AS due FROM standard_reputation_operations WHERE operation_id=$1", [id])).rows[0].due;
  const bringForward = (worker: StandardReputationWorker) =>
    (worker as unknown as { bringNonceHolderForward(): Promise<void> }).bringNonceHolderForward();

  it("brings forward the transaction that holds the signer's next nonce, and no other", async () => fixture(async (pool) => {
    const holder = await operation(pool, "pending", "balance_fee"), behind = await operation(pool, "pending", "balance_fee");
    await held(pool, holder, "prepared", 5); await held(pool, behind, "prepared", 6);
    const { worker, rpc } = reputationWorker(pool);
    // A node already holds a transaction at the next nonce: no gap.
    rpc.getTransactionCount.mockImplementation(async (args: unknown) => (args as { blockTag: string }).blockTag === "pending" ? 6 : 5);
    await bringForward(worker);
    expect([await due(pool, holder), await due(pool, behind)]).toEqual([false, false]);
    // Nothing at the next nonce anywhere but in the journal: the holder goes now, the one behind it waits.
    rpc.getTransactionCount.mockImplementation(async () => 5);
    await bringForward(worker);
    expect([await due(pool, holder), await due(pool, behind)]).toEqual([true, false]);
    const health = await worker.accountHealth() as { nonceGap: Record<string, unknown> };
    expect(health.nonceGap).toMatchObject({ nonce: "5", operationId: holder, kind: "register",
      operationState: "pending", transactionState: "prepared", lastErrorClass: "balance_fee" });
  }), 60_000);

  it("never spends an attempt on the transaction holding the signer's next nonce, so a failing holder is not parked", async () => fixture(async (pool) => {
    const id = await operation(pool, "pending", null);
    await setIntent(pool, id, Math.floor(Date.now() / 1000) + 600);
    await pool.query("UPDATE standard_reputation_operations SET attempts=0,next_attempt_at=now() WHERE operation_id=$1", [id]);
    const { worker, rpc, send } = reputationWorker(pool);
    // The first send meets an empty balance: the transaction is journaled at nonce 1 and waits a minute.
    send.mockRejectedValueOnce(new Error("insufficient funds"));
    await (worker as unknown as { runBatch(): Promise<void> }).runBatch();
    expect((await pool.query("SELECT nonce::text,state FROM standard_reputation_transactions")).rows).toEqual([{ nonce: "1", state: "prepared" }]);
    expect((await pool.query("SELECT attempts,last_error_class FROM standard_reputation_operations")).rows[0]).toEqual({ attempts: 0, last_error_class: "balance_fee" });
    // Long in backoff with three attempts spent, then the node refuses every send.
    await pool.query("UPDATE standard_reputation_operations SET attempts=3,next_attempt_at=now()+interval '50 minutes'");
    send.mockRejectedValue(new Error("service unavailable"));
    for (let tick = 0; tick < 3; tick += 1) {
      await (worker as unknown as { runBatch(): Promise<void> }).runBatch();
      await pool.query("UPDATE standard_reputation_operations SET next_attempt_at=now()+interval '50 minutes'");
    }
    expect(send).toHaveBeenCalledTimes(4);
    expect((await pool.query("SELECT state,attempts,last_error_class FROM standard_reputation_operations")).rows[0])
      .toEqual({ state: "broadcast", attempts: 3, last_error_class: "rpc_finality" });
    expect(rpc.getTransactionCount).toHaveBeenCalled();
  }), 60_000);

  it("leaves a holder parked for the operator to it, reports the gap, and reads no chain while nothing waits long", async () => fixture(async (pool) => {
    const parked = await operation(pool, "operator_attention", "rpc_finality");
    await held(pool, parked, "prepared", 5);
    const { worker, rpc } = reputationWorker(pool);
    rpc.getTransactionCount.mockImplementation(async () => 5);
    await bringForward(worker);
    expect(rpc.getTransactionCount).not.toHaveBeenCalled();
    expect(await due(pool, parked)).toBe(false);
    expect((await worker.accountHealth() as { nonceGap: Record<string, unknown> }).nonceGap)
      .toMatchObject({ nonce: "5", operationId: parked, operationState: "operator_attention" });
    // A pending holder scheduled within the minute is left to its own schedule.
    const soon = await operation(pool, "pending", "rpc_finality");
    await pool.query("UPDATE standard_reputation_operations SET next_attempt_at=now()+interval '30 seconds' WHERE operation_id=$1", [soon]);
    await held(pool, soon, "prepared", 7);
    rpc.getTransactionCount.mockClear();
    await bringForward(worker);
    expect(rpc.getTransactionCount).not.toHaveBeenCalled();
    rpc.getTransactionCount.mockImplementation(async () => 8);
    expect((await worker.accountHealth() as { nonceGap: unknown }).nonceGap).toBeNull();
  }), 60_000);

  it("prepares a registration again when another transaction of the signer used the nonce no node accepted it at", async () => fixture(async (pool) => {
    const id = await operation(pool, "pending", "balance_fee");
    await setIntent(pool, id, Math.floor(Date.now() / 1000) + 600);
    const tx = await transaction(pool, id, "prepared");
    const { worker, rpc, send } = reputationWorker(pool);
    // A payout took nonce 1: the finalized count is past it and this transaction has no receipt.
    rpc.getTransactionCount.mockImplementation(async () => 2);
    const operationRow = (await pool.query("SELECT * FROM standard_reputation_operations WHERE operation_id=$1", [id])).rows[0];
    const transactionRow = (await pool.query("SELECT * FROM standard_reputation_transactions WHERE transaction_id=$1", [tx])).rows[0];
    await (worker as unknown as { resolveNonceConflict(o: unknown, t: unknown): Promise<void> }).resolveNonceConflict(operationRow, transactionRow);
    expect((await pool.query("SELECT state FROM standard_reputation_transactions WHERE transaction_id=$1", [tx])).rows[0].state).toBe("failed");
    const op = (await pool.query("SELECT state,last_error_class,attempts,next_attempt_at<=now() AS due FROM standard_reputation_operations WHERE operation_id=$1", [id])).rows[0];
    expect(op).toEqual({ state: "pending", last_error_class: "nonce_reused", attempts: 4, due: true });
    // The next tick signs it again at the free nonce.
    await (worker as unknown as { runBatch(): Promise<void> }).runBatch();
    expect(send).toHaveBeenCalledOnce();
    expect(parseTransaction(send.mock.calls[0]![0].serializedTransaction).nonce).toBe(2);
  }), 60_000);

  it("keeps a parked registration on the operator's path, which its retry accepts", async () => fixture(async (pool) => {
    const id = await operation(pool, "operator_attention", "rpc_finality");
    await setIntent(pool, id, Math.floor(Date.now() / 1000) + 600);
    const tx = await transaction(pool, id, "prepared");
    const { operator, rpc, send } = reputationWorker(pool);
    rpc.getTransactionCount.mockImplementation(async () => 2);
    await expect(operator.retryReputation(id)).resolves.toEqual({ operationId: id, state: "pending" });
    expect((await pool.query("SELECT state FROM standard_reputation_transactions WHERE transaction_id=$1", [tx])).rows[0].state).toBe("failed");
    expect((await pool.query("SELECT state,attempts FROM standard_reputation_operations WHERE operation_id=$1", [id])).rows[0])
      .toEqual({ state: "pending", attempts: 0 });
    expect(send).not.toHaveBeenCalled();
  }), 60_000);
});

async function deadlineFailure(pool: Pool) {
  await pool.query("UPDATE standard_orders SET provider_task_id='existing-task'");
  await pool.query("UPDATE standard_dispatch_claims SET provider_task_id='existing-task',resolved_at=now()-interval '61 minutes'");
  await pool.query(`INSERT INTO standard_order_transitions (order_id,from_state,to_state,reason_code,fence)
    VALUES ($1,'DISPATCHED','PROVIDER_FAILED','signed_provider_deadline_elapsed',2)`, [orderId]);
}

describe("operator deadline revival (postgres)", () => {
  it.each(["working", "submitted", "dispatching"])("revives %s once, preserving the task and claim", async (state) => fixture(async (pool) => {
    await deadlineFailure(pool);
    const claim = (await pool.query("SELECT * FROM standard_dispatch_claims")).rows;
    const providerStatus = vi.fn(async () => state);
    const operator = new StandardRailOperator(pool, undefined, providerStatus);
    const results = await Promise.allSettled([operator.redispatch(orderId), operator.redispatch(orderId)]);
    expect(results.filter((r) => r.status === "fulfilled")).toEqual([
      { status: "fulfilled", value: { orderId, state: "DISPATCHED" } },
    ]);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(providerStatus).toHaveBeenCalledExactlyOnceWith(
      { orderId, providerTaskId: "existing-task" }, {}, canonicalHash({ old: true }),
    );
    expect((await pool.query("SELECT state,version,lease_fence,provider_task_id FROM standard_orders")).rows[0])
      .toEqual({ state: "DISPATCHED", version: "8", lease_fence: "3", provider_task_id: "existing-task" });
    expect((await pool.query("SELECT * FROM standard_dispatch_claims")).rows).toEqual(claim);
    expect((await pool.query("SELECT * FROM standard_dispatch_recovery")).rows).toEqual([]);
    expect((await pool.query("SELECT from_state,to_state,reason_code FROM standard_order_transitions ORDER BY transition_id")).rows).toEqual([
      { from_state: "DISPATCHED", to_state: "PROVIDER_FAILED", reason_code: "signed_provider_deadline_elapsed" },
      { from_state: "PROVIDER_FAILED", to_state: "DISPATCHED", reason_code: "operator_revived" },
    ]);
    expect((await pool.query("SELECT actor,action,target_id,details FROM standard_operator_actions")).rows).toEqual([
      { actor: "catalog-operator", action: "operator_revived", target_id: orderId,
        details: { providerTaskId: "existing-task", providerState: state } },
    ]);
  }), 60_000);

  it.each(["completed", "failed", "canceled", "input-required", "unknown", "unavailable", "no-task", "no-claim", "wrong-reason", "busy"])(
    "refuses %s without mutation", async (condition) => fixture(async (pool) => {
      await deadlineFailure(pool);
      let reason = `provider_task_not_active:${condition}`;
      if (condition === "no-task") {
        await pool.query("UPDATE standard_orders SET provider_task_id=NULL");
        reason = "provider_task_missing";
      } else if (condition === "no-claim") {
        await pool.query("DELETE FROM standard_dispatch_claims");
        reason = "dispatch_claim_missing";
      } else if (condition === "wrong-reason") {
        // A matching older reason is insufficient: only the latest transition counts.
        await pool.query(`INSERT INTO standard_order_transitions (order_id,from_state,to_state,reason_code,fence)
          VALUES ($1,'DISPATCHED','PROVIDER_FAILED','provider_reported_failure',2)`, [orderId]);
        reason = "order_not_failed_by_deadline";
      } else if (condition === "busy") {
        await pool.query("UPDATE standard_orders SET lease_until=now()+interval '1 minute'");
        reason = "order_driver_active";
      } else if (condition === "unavailable") reason = "provider_status_unavailable_or_invalid";
      const providerStatus = vi.fn(async () => {
        if (condition === "unavailable") throw new Error("provider unavailable");
        return condition;
      });
      const before = (await pool.query("SELECT * FROM standard_orders")).rows;
      const transitions = (await pool.query("SELECT * FROM standard_order_transitions ORDER BY transition_id")).rows;
      const operator = new StandardRailOperator(pool, undefined, providerStatus);
      await expect(operator.redispatch(orderId)).rejects.toThrow(reason);
      if (["no-task", "no-claim", "wrong-reason", "busy"].includes(condition)) expect(providerStatus).not.toHaveBeenCalled();
      expect((await pool.query("SELECT * FROM standard_orders")).rows).toEqual(before);
      expect((await pool.query("SELECT * FROM standard_order_transitions ORDER BY transition_id")).rows).toEqual(transitions);
      expect((await pool.query("SELECT * FROM standard_operator_actions")).rows).toEqual([]);
      const store = new StandardRailStore(pool);
      await expect(store.transition((await store.findById(orderId))!, "DISPATCHED", "operator_revived"))
        .rejects.toThrow("OPERATOR_REDISPATCH_REQUIRED");
    }), 60_000,
  );

  it("opens only DISPATCHED in addition to the existing operator redispatch edge", () => {
    const states = ["DRAFT", "CHALLENGE_ISSUED", "ATTEMPT_OPENED", "VERIFIED", "VERIFY_REJECTED",
      "SETTLE_INVOKED", "FACILITATOR_CONFIRMED", "SETTLEMENT_AMBIGUOUS", "SETTLEMENT_FAILED",
      "EXTERNAL_OR_UNPROVEN_DEPOSIT", "DEPOSIT_FINAL", "RELEASE_FINAL", "DISPATCH_STARTED",
      "DISPATCHED", "DISPATCH_AMBIGUOUS", "FULFILLED", "PROVIDER_FAILED", "INPUT_REQUIRED", "LEGAL_HOLD", "NOT_SETTLED"] as const;
    for (const state of states) {
      const check = () => assertTransition("PROVIDER_FAILED", state);
      if (["RELEASE_FINAL", "DISPATCHED"].includes(state)) expect(check).not.toThrow();
      else expect(check).toThrow();
    }
    expect(isTerminalState("PROVIDER_FAILED")).toBe(true);
  });
});

// Nov 11 testnet: the provider claimed an order, then answered its dispatch
// with a refusal. Recovery kept signing new envelopes, which the provider
// rejected as changed replays, so the order could never reach its task.
describe("operator dispatch adoption (postgres)", () => {
  // Envelopes recovery signed for the same order differ only in nonce and signing time.
  const envelope = (n: number, terms: Record<string, unknown> = {}) => ({
    artifactType: "StandardRailDispatchV2", schemaVersion: 2, issuedAt: 1_000 * n, validBefore: 1_000 * n + 300,
    signature: `0x${String(n).repeat(130).slice(0, 130)}`,
    payload: { dispatchNonce: `0x${String(n).repeat(64).slice(0, 64)}` as Hex, canonicalProviderRequestHash: canonicalHash({}),
      issuedAt: 1_000 * n, validBefore: 1_000 * n + 300, reputationEligible: true, ...terms } });
  async function refused(pool: Pool, count: number, first: Record<string, unknown> = {}) {
    await release(pool);
    const recovery = await new StandardRailJournal(pool).dispatchRecovery(orderId);
    await pool.query("UPDATE standard_orders SET state='DISPATCH_STARTED'");
    await pool.query("UPDATE standard_dispatch_recovery SET retry_pending=true,refusals=$1", [count]);
    const envelopes = Array.from({ length: count }, (_, i) => envelope(i + 1, i === 0 ? first : {}));
    for (const value of envelopes) {
      await pool.query(`INSERT INTO standard_dispatch_refusals
        (order_id,claim_id,dispatch_hash,canonical_dispatch,http_status,reason) VALUES ($1,$2,$3,$4,409,'"dispatch_rejected"')`,
      [orderId, recovery.claim_id, Buffer.from(canonicalHash(value).slice(2), "hex"), value]);
    }
    // The claim row holds the latest refused envelope, as recovery leaves it.
    const latest = envelopes.at(-1)!;
    await pool.query("UPDATE standard_dispatch_claims SET dispatch_nonce=$1,dispatch_hash=$2,canonical_dispatch=$3",
      [Buffer.from(latest.payload.dispatchNonce.slice(2), "hex"), Buffer.from(canonicalHash(latest).slice(2), "hex"), latest]);
    return envelopes;
  }

  it("adopts the refused envelope the provider holds, oldest first, and leaves the order to recovery", async () => fixture(async (pool) => {
    const envelopes = await refused(pool, 3);
    const held = vi.fn(async (_id: string, _listing: unknown, hash: Hex) =>
      hash === canonicalHash(envelopes[1]) ? { taskId: "task-held", state: "working" } : null);
    const operator = new StandardRailOperator(pool, undefined, undefined, held);
    await expect(operator.adoptDispatch(orderId)).resolves.toEqual({ orderId, state: "DISPATCH_STARTED",
      dispatchHash: canonicalHash(envelopes[1]), providerTaskId: "task-held" });
    expect(held.mock.calls.map((call) => call[2])).toEqual([canonicalHash(envelopes[0]), canonicalHash(envelopes[1])]);
    const claim = (await pool.query("SELECT * FROM standard_dispatch_claims")).rows[0];
    expect(claim.canonical_dispatch).toEqual(envelopes[1]);
    expect(`0x${claim.dispatch_hash.toString("hex")}`).toBe(canonicalHash(envelopes[1]));
    expect(`0x${claim.dispatch_nonce.toString("hex")}`).toBe(envelopes[1].payload.dispatchNonce);
    expect(claim).toMatchObject({ invocation_state: "invoked", provider_task_id: null, resolved_at: null });
    expect((await pool.query("SELECT retry_pending FROM standard_dispatch_recovery")).rows).toEqual([{ retry_pending: false }]);
    expect((await pool.query("SELECT state,provider_task_id FROM standard_orders")).rows)
      .toEqual([{ state: "DISPATCH_STARTED", provider_task_id: null }]);
    expect((await pool.query("SELECT action,details FROM standard_operator_actions")).rows).toEqual([{
      action: "operator_dispatch_adopted", details: { dispatchHash: canonicalHash(envelopes[1]),
        replacedDispatchHash: canonicalHash(envelopes[2]), providerTaskId: "task-held", providerState: "working" } }]);
  }), 60_000);

  it.each(["none-held", "unavailable", "task", "state", "busy", "request", "stale"])("refuses %s without mutation", async (condition) =>
    fixture(async (pool) => {
      // "stale": the held envelope was signed under terms recovery no longer signs (for example a new rail profile).
      const envelopes = await refused(pool, 2, condition === "stale" ? { reputationEligible: false } : {});
      let reason = "provider_holds_no_refused_dispatch";
      if (condition === "unavailable") reason = "provider_status_unavailable_or_invalid";
      if (condition === "task") { await pool.query("UPDATE standard_orders SET provider_task_id='task'"); reason = "provider_task_present"; }
      if (condition === "state") { await pool.query("UPDATE standard_orders SET state='DISPATCHED'"); reason = "order_not_dispatching"; }
      if (condition === "busy") { await pool.query("UPDATE standard_orders SET lease_until=now()+interval '1 minute'"); reason = "order_driver_active"; }
      if (condition === "request") { await pool.query(`UPDATE standard_dispatch_claims SET canonical_request='{"changed":true}'`); reason = "dispatch_request_mismatch"; }
      if (condition === "stale") reason = "adopted_dispatch_stale";
      const held = vi.fn(async () => {
        if (condition === "unavailable") throw new Error("provider unavailable");
        return condition === "none-held" ? null : { taskId: "task-held", state: "working" };
      });
      const claims = (await pool.query("SELECT * FROM standard_dispatch_claims")).rows;
      const recovery = (await pool.query("SELECT * FROM standard_dispatch_recovery")).rows;
      await expect(new StandardRailOperator(pool, undefined, undefined, held).adoptDispatch(orderId)).rejects.toThrow(reason);
      if (["task", "state", "busy"].includes(condition)) expect(held).not.toHaveBeenCalled();
      expect((await pool.query("SELECT * FROM standard_dispatch_claims")).rows).toEqual(claims);
      expect((await pool.query("SELECT * FROM standard_dispatch_recovery")).rows).toEqual(recovery);
      expect((await pool.query("SELECT * FROM standard_operator_actions")).rows).toEqual([]);
      expect(envelopes).toHaveLength(2);
    }), 60_000);
});
