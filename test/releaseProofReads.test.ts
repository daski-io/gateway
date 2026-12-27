import { describe, expect, it } from "vitest";
import { encodeAbiParameters, encodeEventTopics, keccak256, pad, parseAbiItem, toHex, type Address, type Hex } from "viem";
import { StandardChainEvidence } from "../src/standardRail/evidence.js";

// StandardChainEvidence.releaseAndProve over a simulated splitter: its state at
// any past block and its logs both follow from one history, and every read is
// counted. Only the client's answers are synthetic; no proof method is stubbed.
const address = (n: number) => pad(toHex(n), { size: 20 }) as Address;
const word = (n: number | bigint) => pad(toHex(n), { size: 32 });
const TOKEN = address(1), SPLITTER = address(2), IMPLEMENTATION = address(3), PAYEE = address(4), RECEIVER = address(5), PAYER = address(6);
const CODE = "0x6000" as Hex, OUTCOME = word(7), POLICY = word(8), COMMITMENT = word(9), DOMAIN = word(10);
const BPS = 250n;
/** Blocks Base makes in a day at five a second. */
const DAY = 432_000n;
const ACTIVATION = 50_000_000n;
const transferEvent = parseAbiItem("event Transfer(address indexed from,address indexed to,uint256 value)");
const releasedEvent = parseAbiItem("event Released(bytes32 indexed outcomeIdHash,uint64 indexed listingEpoch,uint64 indexed releaseSequence,bytes32 policyVersionHash,bytes32 listingCommitmentHash,uint256 grossAmount,uint256 providerNetAmount,uint256 daskiCommissionAmount)");

interface Position { blockNumber: bigint; blockHash: Hex; transactionHash: Hex; transactionIndex: number; logIndex: number }
type Log = Position & { address: Address; removed: false; topics: unknown; data: Hex };
interface Credit extends Position { value: bigint; from: Address }

class SplitterHistory {
  readonly calls: string[] = [];
  readonly windows: Array<[bigint, bigint]> = [];
  readonly credits: Credit[] = [];
  private readonly state: Array<{ block: bigint; balance: bigint; sequence: bigint }> = [];
  private readonly transfers: Log[] = [];
  private readonly released: Log[] = [];
  private readonly receipts = new Map<Hex, { blockNumber: bigint; blockHash: Hex; transactionHash: Hex; transactionIndex: number; status: "success"; logs: Log[] }>();
  private balance: bigint;
  private sequence: bigint;
  private transaction = 0;
  /** What the endpoint answers for one historical state read, when it is wrong. */
  wrongState?: { balance?: bigint; sequence?: bigint };

  constructor(readonly startingBalance = 0n, readonly startingSequence = 0n) {
    this.balance = startingBalance;
    this.sequence = startingSequence;
    this.state.push({ block: ACTIVATION, balance: startingBalance, sequence: startingSequence });
  }

  private position(blockNumber: bigint, logIndex = 0): Position {
    this.transaction += 1;
    return { blockNumber, blockHash: word(blockNumber), transactionHash: word(0xabc000 + this.transaction), transactionIndex: this.transaction, logIndex };
  }

  private transfer(at: Position, from: Address, to: Address, value: bigint): Log {
    return { ...at, address: TOKEN, removed: false,
      topics: encodeEventTopics({ abi: [transferEvent], args: { from, to } }),
      data: encodeAbiParameters([{ type: "uint256" }], [value]) };
  }

  credit(blockNumber: bigint, value: bigint, from: Address = PAYER): Credit {
    const at = this.position(blockNumber);
    this.transfers.push(this.transfer(at, from, SPLITTER, value));
    this.balance += value;
    this.state.push({ block: blockNumber, balance: this.balance, sequence: this.sequence });
    const credit = { ...at, value, from };
    this.credits.push(credit);
    return credit;
  }

  release(blockNumber: bigint): Position {
    const gross = this.balance, commission = gross * BPS / 10_000n, net = gross - commission;
    const at = this.position(blockNumber, 2);
    this.balance = 0n;
    this.sequence += 1n;
    this.state.push({ block: blockNumber, balance: 0n, sequence: this.sequence });
    const event: Log = { ...at, address: SPLITTER, removed: false,
      topics: encodeEventTopics({ abi: [releasedEvent], args: { outcomeIdHash: OUTCOME, listingEpoch: 1n, releaseSequence: this.sequence } }),
      data: encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
        [POLICY, COMMITMENT, gross, net, commission]) };
    this.released.push(event);
    this.receipts.set(at.transactionHash, { ...at, status: "success", logs: [
      this.transfer({ ...at, logIndex: 0 }, SPLITTER, PAYEE, net), this.transfer({ ...at, logIndex: 1 }, SPLITTER, RECEIVER, commission), event] });
    return at;
  }

  /** The history's state at the end of a block. */
  private at(block: bigint) {
    return this.state.filter(entry => entry.block <= block).at(-1)!;
  }

  evidence(head: bigint): StandardChainEvidence {
    const facts: Record<string, unknown> = { canonicalToken: TOKEN, providerPayee: PAYEE, daskiCommissionReceiver: RECEIVER,
      commissionBps: Number(BPS), listingCommitmentHash: COMMITMENT, policyVersionHash: POLICY, outcomeIdHash: OUTCOME,
      listingEpoch: 1n, DOMAIN_SEPARATOR: DOMAIN };
    const answers: Record<string, (args: any) => unknown> = {
      getBlockNumber: () => head,
      getBlock: ({ blockNumber }) => ({ number: blockNumber, hash: word(blockNumber) }),
      getBytecode: () => CODE,
      getStorageAt: () => pad(IMPLEMENTATION, { size: 32 }),
      getTransactionReceipt: ({ hash }) => this.receipts.get(hash),
      readContract: ({ functionName, blockNumber }) => {
        const wrong = blockNumber === ACTIVATION ? undefined : this.wrongState;
        if (functionName === "balanceOf") return wrong?.balance ?? this.at(blockNumber).balance;
        if (functionName === "releaseSequence") return wrong?.sequence ?? this.at(blockNumber).sequence;
        return facts[functionName];
      },
      getLogs: ({ event, args, fromBlock, toBlock }) => {
        this.windows.push([fromBlock, toBlock]);
        const sequence = args?.releaseSequence as bigint | undefined;
        return (event.name === "Released" ? this.released : this.transfers).filter(log =>
          log.blockNumber >= fromBlock && log.blockNumber <= toBlock &&
          (sequence === undefined || (log.topics as Hex[])[3] === word(sequence)));
      },
    };
    const client = Object.fromEntries(Object.entries(answers).map(([method, answer]) =>
      [method, async (args: unknown) => { this.calls.push(method); return answer(args); }]));
    return Object.assign(Object.create(StandardChainEvidence.prototype), {
      clients: [{ host: "offline", client }],
      config: { finalityConfirmations: 12, manifest: { chainEvidencePolicy: { payload: {
        maximumLogPageEvents: 1_000, finalityBlockTimeSeconds: 2, canonicalToken: TOKEN, canonicalTokenRuntimeCodeHash: keccak256(CODE),
        tokenImplementationAddress: IMPLEMENTATION, tokenImplementationRuntimeCodeHash: keccak256(CODE),
        tokenImplementationSlot: word(1), tokenDomainSeparator: DOMAIN } } } },
      // One observation, one endpoint, no retry: a refusal surfaces as itself.
      observe: (_operation: string, work: (endpoint: unknown) => Promise<unknown>) => work({ client, host: "offline" }),
    }) as StandardChainEvidence;
  }

  prove(deposit: Credit, head = this.state.at(-1)!.block + 100n) {
    const listing = {
      commitment: { payload: { canonicalToken: TOKEN, providerPayee: PAYEE, daskiCommissionReceiver: RECEIVER, commissionBps: Number(BPS) } },
      manifest: { payload: { splitterAddress: SPLITTER, splitterActivationBlockNumber: ACTIVATION.toString(), splitterActivationBlockHash: word(ACTIVATION),
        splitterStartingTokenBalance: this.startingBalance.toString(), splitterStartingReleaseSequence: this.startingSequence.toString(),
        splitterRuntimeCodeHash: keccak256(CODE), listingCommitmentHash: COMMITMENT, policyVersionHash: POLICY, outcomeIdHash: OUTCOME, listingEpoch: "1" } },
    };
    return this.evidence(head).releaseAndProve({ listing, order: { payer: deposit.from, grossAmount: deposit.value.toString() }, deposit } as never);
  }
}

/** One order long after the listing's previous sale: its deposit, then its release ten blocks later. */
function idleListing(idleBlocks: bigint) {
  const history = new SplitterHistory();
  history.credit(ACTIVATION + 100n, 1_000_000n);
  history.release(ACTIVATION + 110n);
  const deposit = history.credit(ACTIVATION + 110n + idleBlocks, 2_000_000n);
  history.release(deposit.blockNumber + 10n);
  return { history, deposit };
}

describe("chain reads of one release proof", () => {
  it("do not grow with the time since the listing's previous sale", async () => {
    const reads: Record<string, number> = {};
    for (const days of [0n, 5n, 60n, 365n]) {
      const { history, deposit } = idleListing(days * DAY + 20n);
      expect(await history.prove(deposit)).toMatchObject({ releaseSequence: 2n, providerNetAmount: 1_950_000n, daskiCommissionAmount: 50_000n });
      reads[`${days} days`] = history.calls.length;
    }
    // Reading back to the previous release took 454 reads at 5 days and 31,558 at 365.
    expect(reads).toEqual({ "0 days": 23, "5 days": 23, "60 days": 23, "365 days": 23 });
  });

  it("do not grow with the listing's age before its first sale", async () => {
    const history = new SplitterHistory(300n);
    const deposit = history.credit(ACTIVATION + 90n * DAY, 2_000_000n);
    history.release(deposit.blockNumber + 10n);
    expect(await history.prove(deposit)).toMatchObject({ releaseSequence: 1n });
    expect(history.windows).toHaveLength(2);
  });
});

/** The old accounting, from the whole history: this deposit's share of its release and the balance that release paid out. */
function fullScan(history: SplitterHistory, deposit: Credit, previousRelease: Position | null, release: Position) {
  const order = (left: Position, right: Position) =>
    Number(left.blockNumber - right.blockNumber) || left.transactionIndex - right.transactionIndex;
  const interval = history.credits.filter(credit =>
    (!previousRelease || order(credit, previousRelease) > 0) && order(credit, release) < 0);
  const starting = previousRelease ? 0n : history.startingBalance;
  const before = interval.slice(0, interval.indexOf(deposit)).reduce((sum, credit) => sum + credit.value, starting);
  const commission = (before + deposit.value) * BPS / 10_000n - before * BPS / 10_000n;
  return { providerNetAmount: deposit.value - commission, daskiCommissionAmount: commission };
}

describe("the release proof from the block before the deposit", () => {
  it("attributes every deposit the share a scan of the whole history gives it", async () => {
    // A fixed pseudo-random sequence: idle gaps, donations, several deposits
    // per release, and releases and deposits sharing a block.
    let seed = 7;
    const random = (limit: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % limit; };
    const history = new SplitterHistory(333n, 4n);
    const orders: Array<{ deposit: Credit; previous: Position | null; release: Position }> = [];
    let block = ACTIVATION + 1n, previous: Position | null = null, sharedBlocks = 0;
    for (let round = 0; round < 60; round++) {
      const gap = [0n, 1n, 40n, 9_999n, 10_000n, 3n * DAY][random(6)]!;
      if (gap === 0n && previous) sharedBlocks++;
      block += gap;
      const deposits: Credit[] = [];
      for (let n = random(3); n >= 0; n--) {
        if (random(3) === 0) { history.credit(block, BigInt(random(5_000) + 1), address(99)); block += BigInt(random(3) * 7_000); }
        deposits.push(history.credit(block, BigInt(random(5_000_000) + 1_000)));
        block += BigInt(random(3));
      }
      const release = history.release(block);
      for (const deposit of deposits) orders.push({ deposit, previous, release });
      previous = release;
    }
    expect(sharedBlocks).toBeGreaterThan(3);
    for (const { deposit, previous: before, release } of orders) {
      history.calls.length = 0;
      expect(await history.prove(deposit, release.blockNumber + 100n)).toMatchObject({
        transactionHash: release.transactionHash, ...fullScan(history, deposit, before, release),
      });
      expect(history.calls.length).toBeLessThanOrEqual(40);
    }
  });

  it("starts after a previous release in the deposit's own block", async () => {
    const history = new SplitterHistory();
    history.credit(ACTIVATION + 5n, 700_000n);
    history.credit(ACTIVATION + 90n, 300_000n);
    history.release(ACTIVATION + 90n);
    const deposit = history.credit(ACTIVATION + 90n, 2_000_000n);
    history.release(ACTIVATION + 95n);
    const proof = await history.prove(deposit);
    expect(proof).toMatchObject({ releaseSequence: 2n, providerNetAmount: 1_950_000n });
    const [{ allocation }] = proof.canonicalEvidence.observations as [{ allocation: { initialBalance: string; interval: unknown[] } }];
    expect(allocation.initialBalance).toBe("0");
    expect(allocation.interval).toHaveLength(1);
  });

  it("records the earlier credits as the balance the interval starts from", async () => {
    const history = new SplitterHistory();
    history.credit(ACTIVATION + 100n, 1_000_000n);
    history.release(ACTIVATION + 110n);
    history.credit(ACTIVATION + 200n, 41n, address(99));
    const deposit = history.credit(ACTIVATION + 5n * DAY, 2_000_000n);
    history.release(deposit.blockNumber + 10n);
    const [{ allocation }] = (await history.prove(deposit)).canonicalEvidence.observations as [{ allocation: Record<string, unknown> }];
    expect(allocation).toMatchObject({ initialBalance: "41" });
    expect(allocation.interval).toHaveLength(1);
  });

  it.each([
    ["a balance above the chain's", { balance: 1n }],
    ["a sequence that hides the previous release", { sequence: 0n }],
    ["a sequence before the listing's start", { sequence: -1n }],
    ["a sequence at the release itself", { sequence: 2n }],
  ])("refuses %s", async (_name, wrongState) => {
    const { history, deposit } = idleListing(5n * DAY);
    history.wrongState = wrongState;
    await expect(history.prove(deposit)).rejects.toThrow(/Release payouts|Previous release event|checkpoint does not precede/);
  });

  it("refuses a balance below the chain's", async () => {
    const history = new SplitterHistory();
    history.credit(ACTIVATION + 200n, 41n, address(99));
    const deposit = history.credit(ACTIVATION + 5n * DAY, 2_000_000n);
    history.release(deposit.blockNumber + 10n);
    history.wrongState = { balance: 0n };
    await expect(history.prove(deposit)).rejects.toThrow("Release payouts are missing, reordered, or ambiguous");
  });

  it("refuses a sequence that skips a previous release in the deposit's block", async () => {
    const history = new SplitterHistory();
    history.credit(ACTIVATION + 80n, 700_000n);
    history.release(ACTIVATION + 90n);
    const deposit = history.credit(ACTIVATION + 90n, 2_000_000n);
    history.release(ACTIVATION + 95n);
    history.wrongState = { sequence: 1n };
    await expect(history.prove(deposit)).rejects.toThrow("Release payouts are missing, reordered, or ambiguous");
  });

  it("refuses a deposit whose block a reorg replaced", async () => {
    const { history, deposit } = idleListing(5n * DAY);
    await expect(history.prove({ ...deposit, blockHash: word(1) })).rejects.toThrow("Receipt-bound deposit log is missing or ambiguous");
  });
});
