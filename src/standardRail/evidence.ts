import {
  createPublicClient,
  createWalletClient,
  erc20Abi,
  getAddress,
  http,
  parseAbi,
  parseAbiItem,
  parseEventLogs,
  publicActions,
  keccak256,
  type Address,
  type Chain,
  type Hex,
} from "viem";
import type { FacilitatorNonceLock } from "./facilitatorNonceLock.js";
import type { StandardRailConfig } from "./config.js";
import { classifyRpcFailure } from "../rpc/classification.js";
import { withRpcFailover } from "../rpc/failover.js";
import { orderedRpcTransport } from "../rpc/orderedTransport.js";
import { rpcReadTransport } from "../rpc/readTransport.js";
import { logger } from "../util/logger.js";
import { canonicalHash } from "./canonical.js";
import { chainLogsHash } from "./chainLogHash.js";
import { hasRequiredConfirmations } from "./finality.js";
import type { StandardListing, StandardOrderRecord } from "./types.js";
import { loadLogsPaged, loadNewestLogs } from "./chainLogPagination.js";
import { LogScanPositions } from "./logScanPositions.js";
import { orderScanStart } from "./orderScanStart.js";
import type { SanctionsListStatus, SanctionsScreeningList } from "./sanctionsList.js";
import {
  assertActivationCheckpoint,
  compareEvidencePosition,
  selectBoundDeposit,
  selectBoundRelease,
  verifyReleaseInterval,
  type LogBinding,
  type PositionedEvidence,
  type ReleasedEvidence,
  type TransferEvidence,
} from "./releaseEvidence.js";

const transferAuthorizationAbi = parseAbi([
  "function transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,bytes signature)",
  "function authorizationState(address authorizer,bytes32 nonce) view returns (bool)",
  "event AuthorizationUsed(address indexed authorizer,bytes32 indexed nonce)",
]);
const sanctionsOracleAbi = parseAbi([
  "function isSanctioned(address account) view returns (bool)",
]);
const splitterAbi = parseAbi([
  "function releaseAll() returns (uint256 grossAmount)",
  "function canonicalChainId() view returns (uint256)",
  "function canonicalToken() view returns (address)",
  "function providerPayee() view returns (address)",
  "function daskiCommissionReceiver() view returns (address)",
  "function commissionBps() view returns (uint16)",
  "function policyVersionHash() view returns (bytes32)",
  "function outcomeIdHash() view returns (bytes32)",
  "function listingEpoch() view returns (uint64)",
  "function listingCommitmentHash() view returns (bytes32)",
  "function releaseSequence() view returns (uint64)",
  "event Released(bytes32 indexed outcomeIdHash,uint64 indexed listingEpoch,uint64 indexed releaseSequence,bytes32 policyVersionHash,bytes32 listingCommitmentHash,uint256 grossAmount,uint256 providerNetAmount,uint256 daskiCommissionAmount)",
]);
const transferEvent = parseAbiItem("event Transfer(address indexed from,address indexed to,uint256 value)");
const authorizationUsedEvent = parseAbiItem("event AuthorizationUsed(address indexed authorizer,bytes32 indexed nonce)");
const releasedEvent = parseAbiItem("event Released(bytes32 indexed outcomeIdHash,uint64 indexed listingEpoch,uint64 indexed releaseSequence,bytes32 policyVersionHash,bytes32 listingCommitmentHash,uint256 grossAmount,uint256 providerNetAmount,uint256 daskiCommissionAmount)");
const tokenPolicyAbi = parseAbi(["function DOMAIN_SEPARATOR() view returns (bytes32)"]);
/**
 * Screening reads one endpoint's screening client holds before it refuses
 * more at once. A screening reads the head, then the oracle's code and one
 * multicall at that head, so two screenings fit; the client presents one
 * read at a time anyway, and a deeper queue would only add waiting.
 */
export const SCREENING_MAX_QUEUED_READS = 4;
// A release this gateway submits is awaited only until it is included while
// the release wallet's nonce lock is held; its finality is awaited after
// the lock is released, against this overall deadline.
const RELEASE_INCLUSION_DEADLINE_MS = 60_000;
const RELEASE_FINALITY_DEADLINE_MS = 180_000;
const RELEASE_POLL_MS = 2_000;
interface SourceObservation {
  source: string;
  blockNumber: string;
  blockHash: Hex;
  transactionHash: Hex;
  transactionIndex: number;
  logIndex: number;
  logsHash: Hex;
}

export interface EvidenceResult {
  transactionHash: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  transactionIndex: number;
  logIndex: number;
  evidenceHash: Hex;
  canonicalEvidence: Record<string, unknown>;
  sources: string[];
}

export interface ReleaseEvidenceResult extends EvidenceResult {
  providerNetAmount: bigint;
  daskiCommissionAmount: bigint;
  releaseSequence: bigint;
}

interface ReleaseReference extends LogBinding {
  releaseSequence: bigint;
}

function positioned(event: {
  blockNumber: bigint | null;
  blockHash: Hex | null;
  transactionIndex: number | null;
  logIndex: number | null;
  transactionHash: Hex | null;
}): PositionedEvidence {
  if (
    event.blockNumber === null ||
    event.blockHash === null ||
    event.transactionIndex === null ||
    event.logIndex === null ||
    event.transactionHash === null
  ) {
    throw new Error("Chain log position is incomplete");
  }
  return {
    blockNumber: event.blockNumber,
    blockHash: event.blockHash,
    transactionIndex: event.transactionIndex,
    logIndex: event.logIndex,
    transactionHash: event.transactionHash,
  };
}

/**
 * One order's log search: its event, token, authorization and the first block
 * its listing could sell in. Not the block the search started from: that is
 * placed by the order's age, so it would name a new search on every visit.
 */
function logScanKey(event: "settlement" | "cancellation", token: Address, payer: Address, nonce: Hex, origin: bigint): string {
  return [event, getAddress(token), getAddress(payer), nonce.toLowerCase(), origin.toString()].join(":");
}

function normalizeTransfers(logs: readonly unknown[]): TransferEvidence[] {
  return parseEventLogs({
    abi: erc20Abi,
    logs: logs as never,
    eventName: "Transfer",
  }).map((event) => {
    if (
      event.args.from === undefined ||
      event.args.to === undefined ||
      event.args.value === undefined
    ) throw new Error("ERC-20 transfer log is incomplete");
    return {
      ...positioned(event),
      token: getAddress(event.address),
      from: getAddress(event.args.from),
      to: getAddress(event.args.to),
      value: event.args.value,
    };
  });
}

function normalizeReleases(logs: readonly unknown[]): ReleasedEvidence[] {
  return parseEventLogs({
    abi: splitterAbi,
    logs: logs as never,
    eventName: "Released",
  }).map((event) => {
    const value = event.args;
    if (
      value.outcomeIdHash === undefined ||
      value.listingEpoch === undefined ||
      value.releaseSequence === undefined ||
      value.policyVersionHash === undefined ||
      value.listingCommitmentHash === undefined ||
      value.grossAmount === undefined ||
      value.providerNetAmount === undefined ||
      value.daskiCommissionAmount === undefined
    ) throw new Error("Released log is incomplete");
    return {
      ...positioned(event),
      splitter: getAddress(event.address),
      outcomeIdHash: value.outcomeIdHash,
      listingEpoch: value.listingEpoch,
      releaseSequence: value.releaseSequence,
      policyVersionHash: value.policyVersionHash,
      listingCommitmentHash: value.listingCommitmentHash,
      grossAmount: value.grossAmount,
      providerNetAmount: value.providerNetAmount,
      daskiCommissionAmount: value.daskiCommissionAmount,
    };
  });
}

export class StandardChainEvidence {
  private readonly clients;
  private readonly screeningClients;
  private readonly wallet;
  /** Where each order's settlement and cancellation searches last found nothing. */
  private readonly logScans = new LogScanPositions();

  constructor(
    private readonly config: StandardRailConfig,
    chain: Chain,
    private readonly nonceLock: FacilitatorNonceLock,
    // The OFAC list screened beside the oracle, which stopped updating after
    // March 18, 2026: an account either one names is refused.
    private readonly sanctionsList: SanctionsScreeningList,
  ) {
    this.clients = config.evidenceRpcUrls.map((url) => ({
      url,
      host: new URL(url).hostname,
      client: createPublicClient({
        chain,
        transport: orderedRpcTransport(rpcReadTransport(url), { scope: url, maxPerMinute: config.rpcReadMaxPerMinute, priority: "payment" }),
      }),
    }));
    // Sanctions screening runs before any money moves, for every claimed
    // purchase attempt, which anyone can open with an unfunded signer. It
    // reads through its own ordinary client: never in the payment-proof
    // client's queue, where each held attempt delayed every proof of every
    // paid order (round-6 review A), and never ahead of other readers. Its
    // queue is bounded and each read waits the ordinary two seconds, so a
    // screening the endpoint cannot serve fails before the facilitator
    // settles anything; the claimed authorization stays with recovery,
    // which screens it again.
    this.screeningClients = config.evidenceRpcUrls.map((url) => ({
      url,
      host: new URL(url).hostname,
      client: createPublicClient({
        chain,
        transport: orderedRpcTransport(rpcReadTransport(url), {
          scope: url, maxPerMinute: config.rpcReadMaxPerMinute, maxQueued: SCREENING_MAX_QUEUED_READS,
        }),
      }),
    }));
    this.wallet = createWalletClient({
      account: config.signers.sender.account,
      chain,
      transport: http(config.evidenceRpcUrls[0], { retryCount: 0, timeout: 20_000 }),
    }).extend(publicActions);
  }

  private observe<Result>(
    operation: string,
    work: (endpoint: (typeof this.clients)[number]) => Promise<Result>,
    endpoints: typeof this.clients = this.clients,
  ): Promise<Result> {
    return withRpcFailover(endpoints, work, {
      operation,
      onFallback: (detail) => {
        logger.warn("standard-rail RPC fallback selected", detail);
      },
    });
  }

  private async finalizedReceipt(
    client: (typeof this.clients)[number]["client"], hash: Hex, deadline: number,
  ) {
    // Each observation owns its polling loop. No shared watcher/listener can
    // survive a failed proof and leave the next attempt waiting for 180 seconds.
    for (;;) {
      const [receipt, head] = await Promise.all([
        client.getTransactionReceipt({ hash }).catch(error => {
          if ((error as { name?: string }).name === "TransactionReceiptNotFoundError") return null;
          throw error;
        }),
        client.getBlockNumber(),
      ]);
      if (receipt && hasRequiredConfirmations(head, receipt.blockNumber, this.config.finalityConfirmations))
        return { receipt, head };
      if (Date.now() >= deadline) throw new Error("Transaction finality observation deadline expired");
      await new Promise(resolve => setTimeout(resolve, Math.min(2_000, deadline - Date.now())));
    }
  }

  private async includedReceipt(
    client: (typeof this.clients)[number]["client"], hash: Hex, deadline: number,
  ) {
    for (;;) {
      const receipt = await client.getTransactionReceipt({ hash }).catch(error => {
        if ((error as { name?: string }).name === "TransactionReceiptNotFoundError") return null;
        throw error;
      });
      if (receipt) {
        if (receipt.status !== "success") throw new Error("Release transaction reverted");
        return receipt;
      }
      if (Date.now() >= deadline) throw new Error("Release transaction inclusion deadline expired");
      await new Promise(resolve => setTimeout(resolve, Math.min(1_000, deadline - Date.now())));
    }
  }

  /**
   * Submits `releaseAll()` under the release wallet's nonce lock, which it
   * holds only until the transaction is included: orders of every listing
   * share this wallet, and none waits for another release's finality. A
   * release that already covers the deposit, even one not yet final, is
   * never duplicated (`covered`, asked again under the lock). The calldata
   * carries the builder code when one is configured (BASE_BUILDER_CODE);
   * a signer that refuses it gets the same release without it.
   */
  private async submitRelease(splitter: Address, covered: () => Promise<boolean> = async () => false): Promise<Hex | null> {
    return this.nonceLock.run(async () => {
      if (await covered()) return null;
      const submitted = await this.config.signers.sender.attributed((dataSuffix) => this.wallet.writeContract({
        address: splitter,
        abi: splitterAbi,
        functionName: "releaseAll",
        dataSuffix,
      }));
      const deadline = Date.now() + RELEASE_INCLUSION_DEADLINE_MS;
      await this.observe("evidence.releaseInclusion", ({ client }) => this.includedReceipt(client, submitted, deadline));
      return submitted;
    });
  }

  async finalizedBlockTimestamp(blockNumber: bigint, expectedHash: Hex): Promise<number> {
    const block = await this.observe("evidence.blockTimestamp", ({ client }) => client.getBlock({ blockNumber }));
    if (block.hash !== expectedHash || block.timestamp > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error("Finalized evidence block timestamp is unavailable");
    }
    return Number(block.timestamp);
  }

  async verifyCanonicalToken(chainId: number): Promise<void> {
    if (
      this.config.manifest.chainEvidencePolicy.chainId !== chainId ||
      this.config.manifest.chainEvidencePolicy.environment !== this.config.environment
    ) throw new Error("Chain evidence policy domain mismatch");
    await this.observe("evidence.canonicalToken", async ({ client }) => {
      const head = await client.getBlockNumber();
      await this.tokenPolicyFacts(client, head);
    });
  }

  private async tokenPolicyFacts(
    client: (typeof this.clients)[number]["client"],
    blockNumber?: bigint,
  ): Promise<Record<string, unknown>> {
    const policy = this.config.manifest.chainEvidencePolicy.payload;
    const token = getAddress(policy.canonicalToken);
    // Keep per-source archive reads ordered because public RPCs reject large historical bursts.
    const tokenCode = await client.getBytecode({ address: token, blockNumber });
    const implementationStorage = await client.getStorageAt({
      address: token, slot: policy.tokenImplementationSlot, blockNumber,
    });
    const domainSeparator = await client.readContract({
      address: token,
      abi: tokenPolicyAbi,
      functionName: "DOMAIN_SEPARATOR",
      blockNumber,
    });
    if (!tokenCode || !implementationStorage) throw new Error("Canonical-token code or implementation is unavailable");
    const implementation = getAddress(`0x${implementationStorage.slice(-40)}`);
    const implementationCode = await client.getBytecode({ address: implementation, blockNumber });
    if (
      keccak256(tokenCode) !== policy.canonicalTokenRuntimeCodeHash ||
      implementation !== getAddress(policy.tokenImplementationAddress) ||
      !implementationCode || keccak256(implementationCode) !== policy.tokenImplementationRuntimeCodeHash ||
      domainSeparator !== policy.tokenDomainSeparator
    ) throw new Error("Canonical-token code, implementation, or EIP-712 domain changed");
    return {
      token,
      tokenRuntimeCodeHash: keccak256(tokenCode),
      implementation,
      implementationRuntimeCodeHash: keccak256(implementationCode),
      domainSeparator,
    };
  }

  /** The OFAC list behind /health/ready: confirmed within its maximum age. */
  verifyScreeningList(): Promise<void> {
    return this.sanctionsList.ensureUsable();
  }

  screeningListStatus(): SanctionsListStatus {
    return this.sanctionsList.status();
  }

  async verifyScreeningOracle(
    oracle: Address,
    expectedRuntimeCodeHash: Hex,
  ): Promise<void> {
    await this.observe("evidence.screeningOracle", async ({ client }) => {
      const head = await client.getBlockNumber();
      const code = await client.getBytecode({
        address: getAddress(oracle),
        blockNumber: head,
      });
      if (!code || keccak256(code) !== expectedRuntimeCodeHash) {
        throw new Error("Screening oracle runtime code does not match the pinned policy");
      }
    });
  }

  async proveDeposit(args: {
    order: StandardOrderRecord;
    listing: StandardListing;
    transactionHash: Hex;
    paymentNonce: Hex;
  }): Promise<EvidenceResult> {
    const finalityDeadline = args.order.updatedAt.getTime() +
      args.listing.deadlinePolicy.settlementEvidenceSeconds * 1_000;
    const observation = await this.observe("evidence.proveDeposit", async ({ client, host }) => {
      const { receipt, head } = await this.finalizedReceipt(client, args.transactionHash, finalityDeadline);
      if (
        receipt.status !== "success" ||
        !hasRequiredConfirmations(head, receipt.blockNumber, this.config.finalityConfirmations) ||
        receipt.blockNumber <= BigInt(args.listing.manifest.payload.splitterActivationBlockNumber)
      ) {
        throw new Error("Settlement transaction is not finalized after splitter activation");
      }
      await this.tokenPolicyFacts(client, receipt.blockNumber);
      const used = parseEventLogs({ abi: transferAuthorizationAbi, logs: receipt.logs, eventName: "AuthorizationUsed" })
        .filter((event) =>
          event.address.toLowerCase() === args.listing.commitment.payload.canonicalToken.toLowerCase() &&
          event.args.authorizer !== undefined && args.order.payer !== null &&
          getAddress(event.args.authorizer) === getAddress(args.order.payer) &&
          event.args.nonce === args.paymentNonce
        );
      if (used.length !== 1 || args.order.payer === null) {
        throw new Error("AuthorizationUsed evidence is missing or ambiguous");
      }
      const matching = normalizeTransfers(receipt.logs).filter((event) =>
        event.token === getAddress(args.listing.commitment.payload.canonicalToken) &&
        event.from === getAddress(args.order.payer!) &&
        event.to === getAddress(args.listing.manifest.payload.splitterAddress) &&
        event.value === BigInt(args.order.grossAmount)
      );
      if (matching.length !== 1) throw new Error("Transfer evidence is missing or ambiguous");
      const deposit = selectBoundDeposit({
        transfers: matching,
        binding: matching[0]!,
        token: getAddress(args.listing.commitment.payload.canonicalToken),
        payer: getAddress(args.order.payer),
        splitter: getAddress(args.listing.manifest.payload.splitterAddress),
        grossAmount: BigInt(args.order.grossAmount),
      });
      return {
        source: host,
        blockNumber: receipt.blockNumber.toString(),
        blockHash: receipt.blockHash,
        transactionHash: receipt.transactionHash,
        transactionIndex: receipt.transactionIndex,
        logIndex: deposit.logIndex,
        logsHash: chainLogsHash(receipt.logs),
      } satisfies SourceObservation;
    });
    return this.agree([observation], "deposit");
  }

  async assertNotSanctioned(
    oracle: Address,
    expectedRuntimeCodeHash: Hex,
    accounts: readonly Address[],
  ): Promise<void> {
    if (oracle === "0x0000000000000000000000000000000000000000") {
      throw new Error("Standard-rail screening oracle is not configured");
    }
    const unique = [...new Set(accounts.map((account) => getAddress(account).toLowerCase()))]
      .map((account) => getAddress(account));
    // The list first: a listed account is refused without a chain read, and a
    // list that cannot be trusted refuses like an oracle outage.
    await this.sanctionsList.assertClear(unique);
    const observation = await this.observe("screening.assertNotSanctioned", async ({ client }) => {
      const head = await client.getBlockNumber();
      // Aggregate the per-account reads into one pinned eth_call; keyed RPC quota is the constraint.
      const [code, results] = await Promise.all([
        client.getBytecode({ address: oracle, blockNumber: head }),
        client.multicall({
          contracts: unique.map((account) => ({
            address: oracle,
            abi: sanctionsOracleAbi,
            functionName: "isSanctioned",
            args: [account],
          } as const)),
          allowFailure: false,
          blockNumber: head,
        }),
      ]);
      if (!code || keccak256(code) !== expectedRuntimeCodeHash) {
        throw new Error("Screening oracle runtime code changed");
      }
      return results;
    }, this.screeningClients);
    if (observation.some(Boolean)) throw new Error("SANCTIONS_ADDRESS_REJECTED");
  }

  async authorizationUsed(token: Address, payer: Address, nonce: Hex): Promise<boolean> {
    return this.observe("evidence.authorizationUsed", ({ client }) =>
      client.readContract({
        address: token,
        abi: transferAuthorizationAbi,
        functionName: "authorizationState",
        args: [payer, nonce],
      })
    );
  }

  /** A used nonce is never labeled unpaid: it may mean payment or cancellation. */
  async proveAuthorizationUnpaid(args: {
    token: Address; payer: Address; nonce: Hex; validBefore: number; fromBlock: bigint; orderCreatedAt: Date;
    onObserved?: (observation: Record<string, unknown>) => Promise<void>;
  }): Promise<Record<string, unknown> | null> {
    return this.observe("evidence.authorizationUnpaid", async ({ client }) => {
      const block = await client.getBlock({ blockTag: this.config.finalityTag });
      if (!block.hash) return null;
      await this.tokenPolicyFacts(client, block.number);
      const used = await client.readContract({
        address: args.token, abi: transferAuthorizationAbi, functionName: "authorizationState",
        args: [args.payer, args.nonce], blockNumber: block.number,
      });
      await args.onObserved?.({ blockNumber: block.number.toString(), blockHash: block.hash,
        blockTimestamp: block.timestamp.toString(), nonceUsed: used, validBefore: args.validBefore });
      if (used) {
        // A parked order is visited until it closes, with no deadline. Each
        // visit after the first scans only the blocks after the last one
        // that found nothing (LogScanPositions), still to the finality tag.
        const scan = logScanKey("cancellation", args.token, args.payer, args.nonce, args.fromBlock);
        const cancellations = await this.boundedLogs({
          fromBlock: await this.authorizationScanFrom(client, {
            scan, token: args.token, payer: args.payer, nonce: args.nonce,
            origin: args.fromBlock, toBlock: block.number, orderCreatedAt: args.orderCreatedAt,
          }),
          toBlock: block.number,
          maxEvents: this.config.manifest.chainEvidencePolicy.payload.maximumLogPageEvents,
          load: (fromBlock, toBlock) => client.getLogs({
            address: args.token, event: parseAbiItem("event AuthorizationCanceled(address indexed authorizer,bytes32 indexed nonce)"),
            args: { authorizer: args.payer, nonce: args.nonce }, fromBlock, toBlock,
          }),
        });
        if (cancellations.length === 0) this.logScans.noMatchThrough(scan, block.number);
        if (cancellations.length !== 1 || !cancellations[0]!.transactionHash) return null;
        return { kind: "finalized-cancellation", token: args.token, payer: args.payer, nonce: args.nonce,
          transactionHash: cancellations[0]!.transactionHash, blockNumber: block.number.toString(),
          blockHash: block.hash, blockTimestamp: block.timestamp.toString() };
      }
      if (block.timestamp < BigInt(args.validBefore)) return null;
      return { kind: "finalized-expiry-unused", token: args.token, payer: args.payer, nonce: args.nonce,
        validBefore: args.validBefore, blockNumber: block.number.toString(), blockHash: block.hash,
        blockTimestamp: block.timestamp.toString() };
    });
  }

  async findSettlementTransaction(args: {
    listing: StandardListing;
    payer: Address;
    nonce: Hex;
    orderCreatedAt: Date;
  }): Promise<Hex | null> {
    return this.observe("evidence.findSettlement", async ({ client }) => {
      const token = getAddress(args.listing.commitment.payload.canonicalToken);
      const head = await client.getBlockNumber();
      // The token marks an authorization used in the call that emits its
      // AuthorizationUsed event, and the mark never clears. Unused at this
      // head means no such event at or below it, so the scan below, a request
      // per 10,000 blocks since about the order's creation, is skipped. An
      // unpaid order is visited on every recovery pass until it closes; on
      // 2026-11-28 one stuck sandbox order repeated that scan for 14 hours
      // and used up the RPC provider's daily quota.
      const used = await client.readContract({
        address: token,
        abi: transferAuthorizationAbi,
        functionName: "authorizationState",
        args: [args.payer, args.nonce],
        blockNumber: head,
      });
      if (!used) return null;
      // Used with no AuthorizationUsed event is a cancellation, and a
      // cancelled nonce is never used afterwards, so such an order scans in
      // vain on every visit until it closes. The first visit scans from
      // shortly before the order (orderScanStart); later ones only the
      // blocks after the last scan that found nothing (LogScanPositions).
      const origin = BigInt(args.listing.manifest.payload.splitterActivationBlockNumber) + 1n;
      const scan = logScanKey("settlement", token, args.payer, args.nonce, origin);
      const logs = await this.boundedLogs({
        fromBlock: await this.authorizationScanFrom(client, {
          scan, token, payer: args.payer, nonce: args.nonce,
          origin, toBlock: head, orderCreatedAt: args.orderCreatedAt,
        }),
        toBlock: head,
        maxEvents: this.config.manifest.chainEvidencePolicy.payload.maximumLogPageEvents,
        load: (fromBlock, toBlock) => client.getLogs({
          address: token,
          event: authorizationUsedEvent,
          args: { authorizer: args.payer, nonce: args.nonce },
          fromBlock,
          toBlock,
        }),
      });
      if (logs.length === 0) {
        this.logScans.noMatchThrough(scan, head);
        return null;
      }
      if (logs.length !== 1 || !logs[0]!.transactionHash) {
        throw new Error("Authorization use history is ambiguous");
      }
      return logs[0]!.transactionHash;
    });
  }

  /**
   * The block a search for a used authorization's event reads from: just
   * below its last clean scan, or on a first search shortly before the order.
   * An endpoint that answers but not with the authorization's earlier state
   * leaves the search at `origin`, so no event can be missed. One that is
   * overloaded or unreachable fails the visit, as any other read here does:
   * the whole history would only load it further.
   */
  private async authorizationScanFrom(
    client: (typeof this.clients)[number]["client"],
    args: { scan: string; token: Address; payer: Address; nonce: Hex; origin: bigint; toBlock: bigint; orderCreatedAt: Date },
  ): Promise<bigint> {
    if (this.logScans.has(args.scan)) return this.logScans.fromBlock(args.scan, args.origin);
    try {
      return await orderScanStart({
        origin: args.origin,
        toBlock: args.toBlock,
        orderCreatedAt: args.orderCreatedAt,
        unusedAt: async (blockNumber) => await client.readContract({
          address: args.token, abi: transferAuthorizationAbi, functionName: "authorizationState",
          args: [args.payer, args.nonce], blockNumber,
        }) === false,
      });
    } catch (error) {
      const failure = classifyRpcFailure(error);
      if (
        failure.kind === "backoff" || failure.kind === "local" ||
        ["network", "http_5xx", "http_status"].includes(failure.reason)
      ) throw error;
      logger.warn("authorization search reads the listing's whole history", { reason: failure.reason });
      return args.origin;
    }
  }

  /**
   * Releases this order's deposit from its splitter and proves the payout.
   * Several orders of one listing may settle at once: `releaseAll()` pays out
   * every deposit in the splitter, so the first release after this deposit
   * covers it, whoever submitted it, and the proof attributes this order's
   * share of that release (`verifyReleaseInterval`). Only a submission runs
   * inside `fence` (the rail fence, for money movement); waiting for
   * finality and proving hold no lock.
   */
  async releaseAndProve(args: {
    order: StandardOrderRecord;
    listing: StandardListing;
    deposit: EvidenceResult;
    fence?: <T>(work: () => Promise<T>) => Promise<T>;
  }): Promise<ReleaseEvidenceResult> {
    const splitter = getAddress(args.listing.manifest.payload.splitterAddress);
    const releaseReference = await this.coveringRelease(args, splitter, args.fence ?? (<T>(work: () => Promise<T>) => work()));
    const hash = releaseReference.transactionHash;
    const selected = await this.observe("evidence.proveRelease", async ({ client, host }) => {
      // findCoveringRelease already selected a finalized log. Read the receipt
      // and head directly and bind both below; a retried observation must not
      // re-enter viem's shared receipt watcher for the same transaction.
      const manifest = args.listing.manifest.payload;
      const commitmentView = args.listing.commitment.payload;
      const activationBlockNumber = BigInt(manifest.splitterActivationBlockNumber);
      const maximumPageEvents =
        this.config.manifest.chainEvidencePolicy.payload.maximumLogPageEvents;
      const receipt = await client.getTransactionReceipt({ hash });
      const [head, activationBlock, releaseCode, startingTokenBalance,
        startingReleaseSequence, token, payee, receiver, bps, commitment,
        policyHash, outcomeIdHash, listingEpoch] = await Promise.all([
        client.getBlockNumber(),
        client.getBlock({ blockNumber: activationBlockNumber }),
        client.getBytecode({ address: splitter, blockNumber: receipt.blockNumber }),
        client.readContract({
          address: getAddress(commitmentView.canonicalToken),
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [splitter],
          blockNumber: activationBlockNumber,
        }),
        client.readContract({ address: splitter, abi: splitterAbi,
          functionName: "releaseSequence", blockNumber: activationBlockNumber }),
        client.readContract({ address: splitter, abi: splitterAbi,
          functionName: "canonicalToken", blockNumber: activationBlockNumber }),
        client.readContract({ address: splitter, abi: splitterAbi,
          functionName: "providerPayee", blockNumber: activationBlockNumber }),
        client.readContract({ address: splitter, abi: splitterAbi,
          functionName: "daskiCommissionReceiver", blockNumber: activationBlockNumber }),
        client.readContract({ address: splitter, abi: splitterAbi,
          functionName: "commissionBps", blockNumber: activationBlockNumber }),
        client.readContract({ address: splitter, abi: splitterAbi,
          functionName: "listingCommitmentHash", blockNumber: activationBlockNumber }),
        client.readContract({ address: splitter, abi: splitterAbi,
          functionName: "policyVersionHash", blockNumber: activationBlockNumber }),
        client.readContract({ address: splitter, abi: splitterAbi,
          functionName: "outcomeIdHash", blockNumber: activationBlockNumber }),
        client.readContract({ address: splitter, abi: splitterAbi,
          functionName: "listingEpoch", blockNumber: activationBlockNumber }),
      ]);
      await this.tokenPolicyFacts(client, receipt.blockNumber);
      if (
        receipt.status !== "success" ||
        receipt.transactionHash !== releaseReference.transactionHash ||
        receipt.blockNumber !== releaseReference.blockNumber ||
        receipt.blockHash !== releaseReference.blockHash ||
        receipt.transactionIndex !== releaseReference.transactionIndex ||
        !hasRequiredConfirmations(head, receipt.blockNumber, this.config.finalityConfirmations)
      ) throw new Error("Release transaction is not finalized or receipt-bound");
      assertActivationCheckpoint({
        activationBlockNumber,
        expectedBlockHash: manifest.splitterActivationBlockHash,
        observedBlockHash: activationBlock.hash,
        expectedTokenBalance: BigInt(manifest.splitterStartingTokenBalance),
        observedTokenBalance: startingTokenBalance,
        expectedReleaseSequence: BigInt(manifest.splitterStartingReleaseSequence),
        observedReleaseSequence: startingReleaseSequence,
        depositBlockNumber: args.deposit.blockNumber,
        releaseBlockNumber: receipt.blockNumber,
      });
      if (!releaseCode || keccak256(releaseCode) !== manifest.splitterRuntimeCodeHash) {
        throw new Error("Splitter runtime code changed before the selected release");
      }
      const release = selectBoundRelease({
        releases: normalizeReleases(receipt.logs),
        binding: releaseReference,
        splitter,
        releaseSequence: releaseReference.releaseSequence,
      });
      const checkpoint = await this.releaseCheckpoint(client, {
        token: getAddress(commitmentView.canonicalToken),
        splitter,
        blockNumber: args.deposit.blockNumber - 1n,
        startingReleaseSequence,
        release,
      });
      const previous = await this.previousRelease(
        client,
        splitter,
        checkpoint.blockNumber,
        checkpoint.releaseSequence,
        release,
        maximumPageEvents,
      );
      const creditLogs = await this.boundedLogs({
        fromBlock: previous?.blockNumber ?? checkpoint.blockNumber + 1n,
        toBlock: receipt.blockNumber,
        maxEvents: maximumPageEvents,
        load: (fromBlock, toBlock) => client.getLogs({
          address: getAddress(commitmentView.canonicalToken),
          event: transferEvent,
          args: { to: splitter },
          fromBlock,
          toBlock,
        }),
      });
      if (
        getAddress(token) !== getAddress(commitmentView.canonicalToken) ||
        getAddress(payee) !== getAddress(commitmentView.providerPayee) ||
        getAddress(receiver) !== getAddress(commitmentView.daskiCommissionReceiver) ||
        bps !== commitmentView.commissionBps || commitment !== manifest.listingCommitmentHash ||
        policyHash !== manifest.policyVersionHash || outcomeIdHash !== manifest.outcomeIdHash ||
        listingEpoch !== BigInt(manifest.listingEpoch) || args.order.payer === null
      ) throw new Error("Splitter immutable evidence changed before release");
      const transfers = normalizeTransfers(creditLogs);
      const deposit = selectBoundDeposit({
        transfers,
        binding: {
          blockNumber: args.deposit.blockNumber,
          blockHash: args.deposit.blockHash,
          transactionIndex: args.deposit.transactionIndex,
          logIndex: args.deposit.logIndex,
          transactionHash: args.deposit.transactionHash,
        },
        token: getAddress(commitmentView.canonicalToken),
        payer: getAddress(args.order.payer),
        splitter,
        grossAmount: BigInt(args.order.grossAmount),
      });
      const result = verifyReleaseInterval({
        checkpointBlockNumber: checkpoint.blockNumber,
        checkpointTokenBalance: checkpoint.tokenBalance,
        checkpointReleaseSequence: checkpoint.releaseSequence,
        deposit,
        release,
        previousRelease: previous,
        credits: transfers,
        payoutTransfers: normalizeTransfers(receipt.logs),
        token: getAddress(commitmentView.canonicalToken),
        splitter,
        providerPayee: getAddress(commitmentView.providerPayee),
        daskiCommissionReceiver: getAddress(commitmentView.daskiCommissionReceiver),
        commissionBps: commitmentView.commissionBps,
        outcomeIdHash: manifest.outcomeIdHash,
        listingEpoch: BigInt(manifest.listingEpoch),
        policyVersionHash: manifest.policyVersionHash,
        listingCommitmentHash: manifest.listingCommitmentHash,
      });
      const observation: SourceObservation = {
        source: host,
        blockNumber: receipt.blockNumber.toString(),
        blockHash: receipt.blockHash,
        transactionHash: receipt.transactionHash,
        transactionIndex: receipt.transactionIndex,
        logIndex: release.logIndex,
        logsHash: chainLogsHash(receipt.logs),
      };
      const allocation = {
        providerNetAmount: result.providerNetAmount.toString(),
        daskiCommissionAmount: result.daskiCommissionAmount.toString(),
        releaseSequence: release.releaseSequence.toString(),
        // The splitter's balance where the interval starts: after the previous
        // release, or at the end of the block before the deposit.
        initialBalance: (previous ? 0n : checkpoint.tokenBalance).toString(),
        interval: result.interval.map((credit) => ({
          blockNumber: credit.blockNumber.toString(),
          blockHash: credit.blockHash,
          transactionIndex: credit.transactionIndex,
          logIndex: credit.logIndex,
          transactionHash: credit.transactionHash,
          token: credit.token,
          from: credit.from,
          to: credit.to,
          amount: credit.value.toString(),
          recognizedOrder: compareEvidencePosition(credit, deposit) === 0 &&
            credit.blockHash === deposit.blockHash &&
            credit.transactionHash === deposit.transactionHash,
        })),
      };
      return { observation, allocation };
    });
    const observations = [selected];
    const first = selected;
    const canonicalEvidence = { kind: "release", observations };
    return {
      transactionHash: first.observation.transactionHash,
      blockNumber: BigInt(first.observation.blockNumber),
      blockHash: first.observation.blockHash,
      transactionIndex: first.observation.transactionIndex,
      logIndex: first.observation.logIndex,
      evidenceHash: canonicalHash(canonicalEvidence),
      canonicalEvidence,
      sources: observations.map(({ observation }) => observation.source),
      providerNetAmount: BigInt(first.allocation.providerNetAmount),
      daskiCommissionAmount: BigInt(first.allocation.daskiCommissionAmount),
      releaseSequence: BigInt(first.allocation.releaseSequence),
    };
  }

  /**
   * The finalized release covering this order's deposit. A covering release
   * that is mined but not yet final is waited for; without one (none yet, or
   * one a reorg removed) this order submits one, inside `fence`.
   */
  private async coveringRelease(
    args: { order: StandardOrderRecord; listing: StandardListing; deposit: EvidenceResult },
    splitter: Address,
    fence: <T>(work: () => Promise<T>) => Promise<T>,
  ): Promise<ReleaseReference> {
    const findRelease = (finalOnly = true) =>
      this.observe("evidence.findCoveringRelease", ({ client }) => this.findCoveringRelease(client, args, finalOnly));
    const deadline = Date.now() + RELEASE_FINALITY_DEADLINE_MS;
    for (;;) {
      const final = await findRelease();
      if (final) return final;
      if (Date.now() >= deadline) throw new Error("Finalized release event was not found after release submission");
      let mined = await findRelease(false);
      if (!mined) {
        try {
          await fence(() => this.submitRelease(splitter, async () => Boolean(await findRelease(false))));
        } catch (error) {
          // A release another order submitted may have emptied the splitter
          // first, so this one reverts: that release covers this deposit.
          if (!await findRelease(false)) throw error;
        }
        mined = await findRelease(false);
      }
      // Until the mined release can be final, only the head is read, and
      // only about when its missing confirmations are due at the listing's
      // signed block time; the covering release is looked up again once it
      // has them. Every read shares the endpoint's budget with other orders.
      const blockMs = this.config.manifest.chainEvidencePolicy.payload.finalityBlockTimeSeconds * 1_000;
      let wait = RELEASE_POLL_MS;
      for (;;) {
        await new Promise(resolve => setTimeout(resolve, wait));
        if (!mined || Date.now() >= deadline) break;
        const head = await this.observe("evidence.releaseFinalityHead", ({ client }) => client.getBlockNumber());
        if (hasRequiredConfirmations(head, mined.blockNumber, this.config.finalityConfirmations)) break;
        const missing = Number(mined.blockNumber + BigInt(this.config.finalityConfirmations - 1) - head);
        wait = Math.min(Math.max(RELEASE_POLL_MS, missing * blockMs), Math.max(0, deadline - Date.now()));
      }
    }
  }

  /** The first release after the deposit: finalized, or with `finalOnly` false, the first mined one. */
  private async findCoveringRelease(
    client: (typeof this.clients)[number]["client"],
    args: { order: StandardOrderRecord; listing: StandardListing; deposit: EvidenceResult },
    finalOnly = true,
  ): Promise<ReleaseReference | null> {
    const head = await client.getBlockNumber();
    const confirmationDepth = finalOnly ? BigInt(this.config.finalityConfirmations - 1) : 0n;
    if (head < confirmationDepth) return null;
    const finalizedBlock = head - confirmationDepth;
    const activationBlock = BigInt(args.listing.manifest.payload.splitterActivationBlockNumber);
    const fromBlock = args.deposit.blockNumber > activationBlock
      ? args.deposit.blockNumber
      : activationBlock + 1n;
    if (finalizedBlock < fromBlock) return null;
    const raw = await loadLogsPaged({
      fromBlock,
      toBlock: finalizedBlock,
      maximumPageEvents: this.config.manifest.chainEvidencePolicy.payload.maximumLogPageEvents,
      load: (pageFrom, pageTo) => client.getLogs({
        address: getAddress(args.listing.manifest.payload.splitterAddress),
        event: releasedEvent,
        fromBlock: pageFrom,
        toBlock: pageTo,
      }),
    });
    const depositBinding: LogBinding = {
      blockNumber: args.deposit.blockNumber,
      blockHash: args.deposit.blockHash,
      transactionIndex: args.deposit.transactionIndex,
      logIndex: args.deposit.logIndex,
      transactionHash: args.deposit.transactionHash,
    };
    const covering = normalizeReleases(raw)
      .filter((event) =>
        compareEvidencePosition(event, depositBinding) > 0 &&
        event.releaseSequence > BigInt(args.listing.manifest.payload.splitterStartingReleaseSequence)
      )
      .sort(compareEvidencePosition)[0];
    if (!covering) return null;
    return {
      blockNumber: covering.blockNumber,
      blockHash: covering.blockHash,
      transactionIndex: covering.transactionIndex,
      logIndex: covering.logIndex,
      transactionHash: covering.transactionHash,
      releaseSequence: covering.releaseSequence,
    };
  }

  /**
   * The splitter's balance and release sequence at the end of the block before
   * the deposit, where the release's accounting starts. Reading back to the
   * previous release instead grew with the time since the listing's last sale:
   * 43 log windows a day, twice per order, at five blocks a second. On
   * 2026-12-27 that filled the sandbox endpoint's read budget for eight minutes.
   *
   * The splitter's verified code pays out its whole balance on each release,
   * moves the token at no other time and numbers releases one by one. So when
   * the sequence here is already the release's predecessor, no release lies
   * between this block and the release, and the balance is every earlier credit
   * the release pays out. A lower sequence puts the predecessor in the
   * deposit's block or later, where `previousRelease` requires its event. The
   * release's own gross amount must still equal the balance plus every credit
   * (`verifyReleaseInterval`), so a wrong balance is refused, not recorded.
   */
  private async releaseCheckpoint(
    client: (typeof this.clients)[number]["client"],
    args: { token: Address; splitter: Address; blockNumber: bigint; startingReleaseSequence: bigint; release: ReleasedEvidence },
  ): Promise<{ blockNumber: bigint; tokenBalance: bigint; releaseSequence: bigint }> {
    const { blockNumber } = args;
    const [tokenBalance, releaseSequence] = await Promise.all([
      client.readContract({ address: args.token, abi: erc20Abi,
        functionName: "balanceOf", args: [args.splitter], blockNumber }),
      client.readContract({ address: args.splitter, abi: splitterAbi,
        functionName: "releaseSequence", blockNumber }),
    ]);
    if (releaseSequence < args.startingReleaseSequence || releaseSequence >= args.release.releaseSequence)
      throw new Error("Release sequence checkpoint does not precede the release");
    return { blockNumber, tokenBalance, releaseSequence };
  }

  /** The release before `release`, or null when the checkpoint already follows it. */
  private async previousRelease(
    client: (typeof this.clients)[number]["client"],
    splitter: Address,
    checkpointBlock: bigint,
    checkpointReleaseSequence: bigint,
    release: ReleasedEvidence,
    maximumPageEvents: number,
  ): Promise<ReleasedEvidence | null> {
    if (release.releaseSequence === checkpointReleaseSequence + 1n) return null;
    if (release.releaseSequence <= checkpointReleaseSequence + 1n) {
      throw new Error("Release sequence is outside the checkpointed history");
    }
    // The splitter's verified code numbers releases one by one, so the
    // predecessor is the newest earlier release with the previous sequence.
    // It lies between the checkpoint and this release.
    const isPredecessor = (event: ReleasedEvidence) =>
      event.releaseSequence === release.releaseSequence - 1n &&
      compareEvidencePosition(event, release) < 0;
    const raw = await loadNewestLogs({
      fromBlock: checkpointBlock + 1n,
      toBlock: release.blockNumber,
      maximumPageEvents,
      load: (fromBlock, toBlock) => client.getLogs({
        address: splitter,
        event: releasedEvent,
        args: { releaseSequence: release.releaseSequence - 1n },
        fromBlock,
        toBlock,
      }),
      matches: log => normalizeReleases([log]).some(isPredecessor),
    });
    const previous = normalizeReleases(raw).filter(isPredecessor);
    if (previous.length !== 1) throw new Error("Previous release event is missing or ambiguous");
    return previous[0]!;
  }

  private async boundedLogs<T>(args: {
    fromBlock: bigint;
    toBlock: bigint;
    maxEvents: number;
    load(fromBlock: bigint, toBlock: bigint): Promise<readonly T[]>;
  }): Promise<T[]> {
    return loadLogsPaged({
      fromBlock: args.fromBlock,
      toBlock: args.toBlock,
      maximumPageEvents: args.maxEvents,
      load: args.load,
    });
  }

  private agree(observations: SourceObservation[], kind: string): EvidenceResult {
    if (observations.length !== 1) {
      throw new Error("Chain evidence requires one selected RPC source");
    }
    const first = observations[0]!;
    const canonicalEvidence = { kind, observations };
    return {
      transactionHash: first.transactionHash,
      blockNumber: BigInt(first.blockNumber),
      blockHash: first.blockHash,
      transactionIndex: first.transactionIndex,
      logIndex: first.logIndex,
      evidenceHash: canonicalHash(canonicalEvidence),
      canonicalEvidence,
      sources: observations.map((item) => item.source),
    };
  }
}
