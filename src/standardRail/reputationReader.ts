import { orderedRpcTransport } from "../rpc/orderedTransport.js";
import { rpcReadTransport } from "../rpc/readTransport.js";
import {
  createPublicClient,
  type Address,
  type Chain,
  type Hex,
} from "viem";
import type { Pool } from "../db/pool.js";
import { withRpcFailover } from "../rpc/failover.js";
import { logger } from "../util/logger.js";
import {
  agentIndexAbi,
  identityRegistryAbi,
  reputationStorageAbi,
  reputationStorageEventsAbi,
} from "../marketplace/abis.js";
import { supportsOrderRecoveries } from "../marketplace/recoveryVersion.js";
import type { StandardRailConfig } from "./config.js";
import { LOG_BLOCK_WINDOW, loadLogsPaged } from "./chainLogPagination.js";
import {
  presentReputation,
  type ProjectedReputationRecord,
} from "./reputationProjection.js";

interface OutcomeDescriptor {
  providerAgentId: string;
  serviceId: Hex;
  outcomeId: string;
  listingManifestHash: Hex;
}

interface ReputationSnapshot {
  providers: Map<string, ReturnType<typeof presentReputation>>;
  services: Map<Hex, ReturnType<typeof presentReputation>>;
  safeBlock: string;
}

interface SettlementRow {
  order_key: string;
  settlement_tx_hash: string | null;
  provider_agent_id: string;
  service_id: string;
  listing_manifest_hash: string;
  outcome_id: string;
  service_name: string | null;
  skill_name: string | null;
}

interface BuyerIdentity {
  agentId: string | null;
  name: string | null;
}

/** The fields of a ReputationStorage record that the projection presents. */
interface ChainRecordValue {
  orderKey: Hex;
  providerAgentId: bigint;
  serviceId: Hex;
  payer: Address;
  grossAmount: bigint;
  paidAt: bigint;
  outcome: number;
  confirmation: number;
  outcomeAttestationDelay: bigint;
  outcomeRecorded: boolean;
  reputationEligible: boolean;
  listingManifestHash: Hex;
}

interface ChainRecord {
  record: ChainRecordValue;
  refundedAmount: bigint;
  /**
   * Whether a provider recovered this Failed record: false for a record a
   * recovery cannot attach to, null where the contract does not record
   * recoveries or this record's read failed.
   */
  recovered: boolean | null;
}

/**
 * Every ReputationStorage record as of `block`, the block the log cursor has
 * processed: what a full walk reads, kept current between walks by the
 * contract's own events.
 */
interface ChainProjection {
  block: bigint;
  /** Order keys, lowercase, in the contract's `recordKeys` order. */
  keys: readonly string[];
  records: ReadonlyMap<string, ChainRecord>;
  /** The contract at `block` records recoveries and its version was read. */
  recoveriesRecorded: boolean;
  /** The version read failed: the next refresh walks again. */
  versionUnread: boolean;
  /**
   * Logs inside the reorg margin that are already applied
   * (`blockHash:logIndex` to block), so re-reading the margin re-reads no order.
   */
  applied: ReadonlyMap<string, bigint>;
}

interface ReputationLog {
  eventName?: string;
  args?: { orderKey?: Hex };
  blockNumber: bigint | null;
  blockHash: Hex | null;
  logIndex: number | null;
}

/** The log cursor cannot continue: the projection is rebuilt by a full walk. */
class WalkRequired extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "WalkRequired";
  }
}

// The last good snapshot is always served at once and refreshed in the
// background, so a request never waits on the chain except the very first.
// A refresh asks for the logs ReputationStorage emitted since the cursor, at
// the configured finality tag, and re-reads only the orders they name, in one
// multicall; a refresh whose tag head has not passed the cursor makes no log
// query. Every record is walked at startup, once a day, and whenever the log
// query fails, so an endpoint without eth_getLogs (or with a range limit that
// splitting cannot meet) still keeps the projection current. Daski's own
// writes call invalidate() with their block, which refreshes at once and then
// after 10, 20, 40 and 80 seconds until the tag head reaches that block.
const DEFAULT_REFRESH_MILLISECONDS = 90_000;
/** A walk of every record that also reconciles the event-built projection. */
const FULL_WALK_INTERVAL_MS = 24 * 60 * 60_000;
/**
 * Buyer names live in AgentIndex and the identity registry, which emit nothing
 * ReputationStorage's cursor sees: every buyer is re-resolved this often, and
 * the buyers of orders an event names at once.
 */
const BUYER_REFRESH_INTERVAL_MS = 60 * 60_000;
/**
 * A registration whose log the cursor missed leaves the record count above
 * the projection's: a log pass reads the count at least this often (with the
 * orders it re-reads, or on its own) and walks when it differs.
 */
const COUNT_CHECK_INTERVAL_MS = 60 * 60_000;
/**
 * After Daski's own write, the first catch-up refresh is this far away and
 * each later one twice as far as the one before...
 */
const CATCH_UP_FIRST_DELAY_MS = 10_000;
/** ...and none starts later than this after the write; the ordinary cadence continues after it. */
const CATCH_UP_LIMIT_MS = 5 * 60_000;
/**
 * A scheduled refresh is skipped when the last one (started by a request or a
 * write) is younger than this, or than half the interval if that is shorter.
 */
const SCHEDULED_SKIP_MS = 15_000;
/** Blocks below the cursor that each log query reads again (about a minute on Base). */
const REORG_MARGIN_BLOCKS = 32n;
/** A cursor further behind than one log window is replaced by a walk. */
const MAX_FOLLOW_BLOCKS = LOG_BLOCK_WINDOW;
const MULTICALL_BATCH_BYTES = 8_192;

function snapshotKey(outcomes: readonly OutcomeDescriptor[]): string {
  return outcomes.map((item) =>
    `${item.providerAgentId}:${item.serviceId}:${item.listingManifestHash}`
  ).sort().join("|");
}

function inlineAgentName(uri: string): string | null {
  if (!uri.startsWith("data:") || uri.length > 90_000) return null;
  const comma = uri.indexOf(",");
  if (comma < 0) return null;
  try {
    const metadata = uri.slice(5, comma);
    const payload = uri.slice(comma + 1);
    const decoded = /;base64(?:;|$)/i.test(metadata)
      ? Buffer.from(payload, "base64").toString("utf8")
      : decodeURIComponent(payload);
    if (Buffer.byteLength(decoded, "utf8") > 65_536) return null;
    const value = JSON.parse(decoded) as Record<string, unknown>;
    const name = typeof value.name === "string" ? value.name.trim() : "";
    return name.length > 0 && name.length <= 64 && !/[\u0000-\u001f\u007f]/.test(name)
      ? name
      : null;
  } catch {
    return null;
  }
}

function asOutcome(value: OutcomeDescriptor): OutcomeDescriptor {
  return {
    providerAgentId: value.providerAgentId,
    serviceId: value.serviceId,
    outcomeId: value.outcomeId,
    listingManifestHash: value.listingManifestHash,
  };
}

/** Only an eligible record whose recorded outcome is Failed can be recovered. */
function recoveryApplies(record: ChainRecordValue): boolean {
  return record.reputationEligible && record.outcomeRecorded && record.outcome === 1;
}

/** What the projection presents of a record, for the daily reconciliation. */
function recordFingerprint({ record, refundedAmount }: ChainRecord): string {
  return [
    record.orderKey, record.providerAgentId, record.serviceId, record.listingManifestHash,
    record.payer, record.grossAmount, record.paidAt, record.outcome, record.confirmation,
    record.outcomeAttestationDelay, record.outcomeRecorded, record.reputationEligible, refundedAmount,
  ].map((value) => String(value).toLowerCase()).join("|");
}

export { presentReputation } from "./reputationProjection.js";

export class DirectReputationReader {
  private readonly clients;
  private readonly refreshIntervalMs: number;
  private snapshot: {
    key: string;
    value: ReputationSnapshot;
    refreshedAt: number;
    stale: boolean;
  } | null = null;
  private loading: { key: string; promise: Promise<ReputationSnapshot> } | null = null;
  private lastOutcomes: OutcomeDescriptor[] | null = null;
  private timer: NodeJS.Timeout | null = null;
  private failing = false;

  private projection: ChainProjection | null = null;
  private syncing: Promise<ChainProjection> | null = null;
  /** Time of the last successful chain refresh (walk or log pass). */
  private syncedAt = 0;
  /** Time of the last successful full walk. */
  private walkedAt = 0;
  /** A refresh is due regardless of age: the timer fired or the last one failed. */
  private chainDue = false;
  /** invalidate() was called after the last refresh started. */
  private invalidated = false;
  private followFailing = false;
  /** Resolved buyers by lowercase payer, kept between refreshes. */
  private buyers = new Map<string, BuyerIdentity>();
  private buyersAt = 0;
  private buyersDue = false;
  /** Time the record count was last compared with the projection. */
  private countCheckedAt = 0;
  /** The highest block of a Daski write the projection has not reached yet. */
  private awaitedBlock: bigint | null = null;
  private awaitedUntil = 0;
  private catchUpDelayMs = CATCH_UP_FIRST_DELAY_MS;
  private catchUpTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: StandardRailConfig,
    chain: Chain,
    private readonly pool: Pick<Pool, "query">,
    private readonly addresses: { agentIndex: Address; identityRegistry: Address },
  ) {
    this.refreshIntervalMs = config.chainProjectionRefreshMs ?? DEFAULT_REFRESH_MILLISECONDS;
    this.clients = config.evidenceRpcUrls.map((url) => ({
      url,
      host: new URL(url).hostname,
      client: createPublicClient({
        chain,
        transport: orderedRpcTransport(rpcReadTransport(url), { scope: url, maxPerMinute: config.rpcReadMaxPerMinute }),
      }),
    }));
  }

  private observe<Result>(
    operation: string,
    work: (endpoint: (typeof this.clients)[number]) => Promise<Result>,
  ): Promise<Result> {
    return withRpcFailover(this.clients, work, {
      operation: "reputationProjection." + operation,
      onFallback: (detail) => {
        logger.warn("direct reputation RPC fallback selected", detail);
      },
      // The chain answered and the cursor cannot use the answer: walk instead,
      // never retry the same pass.
      terminal: (error) => error instanceof WalkRequired,
    });
  }

  /** Time of the last successful projection refresh, or null before the first. */
  refreshedAt(): Date | null {
    return this.snapshot ? new Date(this.snapshot.refreshedAt) : null;
  }

  /** Resolves once no refresh is in flight; refresh failures are logged, not thrown. */
  async settled(): Promise<void> {
    while (this.loading) await this.loading.promise.then(() => undefined, () => undefined);
  }

  /** Refreshes the snapshot on the configured cadence until stopped. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      // A refresh that a request or a write started just before stands in for
      // this one, so the two never run back to back; with no requests the gap
      // stays within an interval and SCHEDULED_SKIP_MS.
      if (this.syncing) return;
      if (Date.now() - this.syncedAt < Math.min(SCHEDULED_SKIP_MS, this.refreshIntervalMs / 2)) return;
      this.chainDue = true;
      if (this.lastOutcomes) this.refreshInBackground(this.lastOutcomes);
    }, this.refreshIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.catchUpTimer) clearTimeout(this.catchUpTimer);
    this.catchUpTimer = null;
    this.awaitedBlock = null;
  }

  /**
   * A new on-chain write landed (in `blockNumber`, when known): keep serving
   * the snapshot and refresh it now. Until the projection reaches that block,
   * refreshes follow after 10, 20, 40 and 80 seconds (each gap doubling, none
   * later than 5 minutes after the write); one whose tag head has not moved
   * costs a single block read.
   */
  invalidate(blockNumber?: bigint): void {
    if (
      blockNumber !== undefined && !(this.projection && this.projection.block >= blockNumber) &&
      (this.awaitedBlock === null || blockNumber > this.awaitedBlock)
    ) {
      // A later write starts the catch-up over.
      this.awaitedBlock = blockNumber;
      this.awaitedUntil = Date.now() + CATCH_UP_LIMIT_MS;
      this.catchUpDelayMs = CATCH_UP_FIRST_DELAY_MS;
      if (this.catchUpTimer) clearTimeout(this.catchUpTimer);
      this.catchUpTimer = null;
    }
    if (this.snapshot) this.snapshot.stale = true;
    this.invalidated = true;
    if (this.lastOutcomes) this.refreshInBackground(this.lastOutcomes);
  }

  // After each refresh, while a write's block is still above the projection,
  // the next catch-up refresh is twice as far away as the last, unless it
  // would start past the write's time limit. Catch-up only makes the cheap
  // log pass: while the log query or a refresh is failing, every refresh may
  // read every record, so those stay on the ordinary cadence.
  private scheduleCatchUp(): void {
    if (this.awaitedBlock === null || this.catchUpTimer) return;
    const delay = this.catchUpDelayMs;
    if (
      this.followFailing || this.chainDue ||
      (this.projection && this.projection.block >= this.awaitedBlock) ||
      Date.now() + delay > this.awaitedUntil
    ) {
      this.awaitedBlock = null;
      return;
    }
    this.catchUpDelayMs = delay * 2;
    this.catchUpTimer = setTimeout(() => {
      this.catchUpTimer = null;
      this.invalidated = true;
      if (this.lastOutcomes) this.refreshInBackground(this.lastOutcomes);
    }, delay);
    this.catchUpTimer.unref();
  }

  async forOutcomes(outcomes: readonly OutcomeDescriptor[]): Promise<ReputationSnapshot> {
    const descriptors = outcomes.map(asOutcome);
    this.lastOutcomes = descriptors;
    const snapshot = this.snapshot;
    if (!snapshot) return this.load(descriptors);
    if (
      snapshot.stale || snapshot.key !== snapshotKey(descriptors) ||
      Date.now() - snapshot.refreshedAt >= this.refreshIntervalMs
    ) {
      this.refreshInBackground(descriptors);
    }
    return snapshot.value;
  }

  private refreshInBackground(descriptors: OutcomeDescriptor[]): void {
    this.load(descriptors).catch(() => undefined);
  }

  // One refresh per outcome set at a time. A failed refresh keeps the last
  // snapshot and is logged once per failure streak; only a first read with
  // nothing to fall back on surfaces the error.
  private load(descriptors: OutcomeDescriptor[]): Promise<ReputationSnapshot> {
    const key = snapshotKey(descriptors);
    if (this.loading?.key === key) return this.loading.promise;
    const promise = this.readOutcomes(descriptors)
      .then((value) => {
        this.snapshot = { key, value, refreshedAt: this.syncedAt, stale: false };
        if (this.failing) {
          this.failing = false;
          logger.info("public reputation projection refresh recovered");
        }
        return value;
      }, (error: unknown) => {
        if (!this.failing) {
          this.failing = true;
          logger.warn("public reputation projection refresh failed; serving the last snapshot", {
            error,
          });
        }
        if (this.snapshot) return this.snapshot.value;
        throw error;
      })
      .finally(() => {
        if (this.loading?.promise === promise) this.loading = null;
        // A write landed while this refresh was already reading the chain.
        if (this.invalidated && this.lastOutcomes) this.refreshInBackground(this.lastOutcomes);
      });
    this.loading = { key, promise };
    return promise;
  }

  private async readOutcomes(outcomes: OutcomeDescriptor[]): Promise<ReputationSnapshot> {
    return this.present(outcomes, await this.syncChain());
  }

  // One chain refresh at a time, shared by every outcome set. A changed
  // outcome set alone is presented again from the current projection with no
  // chain reads.
  private syncChain(): Promise<ChainProjection> {
    if (this.syncing) return this.syncing;
    if (
      this.projection && !this.chainDue && !this.invalidated &&
      Date.now() - this.syncedAt < this.refreshIntervalMs
    ) {
      return Promise.resolve(this.projection);
    }
    this.chainDue = false;
    this.invalidated = false;
    const promise = this.sync()
      .then((projection) => {
        this.projection = projection;
        this.syncedAt = Date.now();
        return projection;
      }, (error: unknown) => {
        this.chainDue = true;
        throw error;
      })
      .finally(() => {
        if (this.syncing === promise) this.syncing = null;
        this.scheduleCatchUp();
      });
    this.syncing = promise;
    return promise;
  }

  private async sync(): Promise<ChainProjection> {
    const previous = this.projection;
    let projection: ChainProjection;
    // The orders this refresh read again, or null when it walked every record.
    let touched: readonly string[] | null = null;
    if (!previous || previous.versionUnread || Date.now() - this.walkedAt >= FULL_WALK_INTERVAL_MS) {
      projection = await this.reconcile(previous && !previous.versionUnread ? previous : null);
    } else {
      try {
        const countDue = Date.now() - this.countCheckedAt >= COUNT_CHECK_INTERVAL_MS;
        let countChecked: boolean;
        let logsQueried: boolean;
        ({ projection, touched, countChecked, logsQueried } = await this.follow(previous, countDue));
        if (countChecked) this.countCheckedAt = Date.now();
        // Only a log query that answered ends a failure streak.
        if (logsQueried && this.followFailing) {
          this.followFailing = false;
          logger.info("public reputation log cursor recovered");
        }
      } catch (error) {
        if (error instanceof WalkRequired) {
          logger.info("public reputation projection walks every record", { reason: error.message });
        } else if (!this.followFailing) {
          this.followFailing = true;
          logger.warn("public reputation log query failed; walking every record instead", { error });
        }
        projection = await this.walk();
      }
    }
    if (touched === null) this.walkedAt = this.countCheckedAt = Date.now();
    await this.refreshBuyers(projection, touched);
    return projection;
  }

  // The startup and daily walk. With a projection to check, the cursor first
  // catches up to its head and the walk reads that same block, so any record
  // that differs is an event the cursor missed; it is logged and the walk wins.
  private async reconcile(previous: ChainProjection | null): Promise<ChainProjection> {
    if (previous) {
      let followed: ChainProjection | null = null;
      try {
        followed = (await this.follow(previous)).projection;
      } catch {
        // Fall through to a plain walk at the head.
      }
      if (followed) {
        const walked = await this.walk(followed.block).catch(() => null);
        if (walked) {
          this.reportMissedEvents(followed, walked);
          return walked;
        }
      }
    }
    return this.walk();
  }

  private reportMissedEvents(followed: ChainProjection, walked: ChainProjection): void {
    let differing = 0;
    for (const key of walked.keys) {
      const ours = followed.records.get(key);
      const theirs = walked.records.get(key)!;
      if (
        !ours || recordFingerprint(ours) !== recordFingerprint(theirs) ||
        (ours.recovered !== null && theirs.recovered !== null && ours.recovered !== theirs.recovered)
      ) differing++;
    }
    const extra = followed.keys.filter((key) => !walked.records.has(key)).length;
    if (differing > 0 || extra > 0 || followed.keys.length !== walked.keys.length) {
      logger.warn("public reputation log cursor missed chain changes; the daily walk corrected them", {
        block: walked.block.toString(),
        differing,
        extra,
      });
    }
  }

  // Every record at the tag head (or at `pinned`), as the projection always read it.
  private walk(pinned?: bigint): Promise<ChainProjection> {
    return this.observe("refresh", async ({ client }) => {
      const blockNumber = pinned ?? (await client.getBlock({ blockTag: this.config.finalityTag })).number;
      const count = await client.readContract({
        address: this.config.reputationContract,
        abi: reputationStorageAbi,
        functionName: "getRecordCount",
        blockNumber,
      });
      if (count > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error("Public reputation record count exceeds the supported integer range");
      }
      const keys = Number(count) === 0 ? [] : await client.multicall({
        contracts: Array.from({ length: Number(count) }, (_, index) => ({
          address: this.config.reputationContract,
          abi: reputationStorageAbi,
          functionName: "recordKeys",
          args: [BigInt(index)],
        } as const)),
        allowFailure: false,
        batchSize: MULTICALL_BATCH_BYTES,
        blockNumber,
      });
      const [recordValues, refundValues] = await Promise.all([
        keys.length === 0 ? [] : client.multicall({
          contracts: keys.map((orderKey) => ({
            address: this.config.reputationContract,
            abi: reputationStorageAbi,
            functionName: "getRecord",
            args: [orderKey],
          } as const)),
          allowFailure: false,
          batchSize: MULTICALL_BATCH_BYTES,
          blockNumber,
        }),
        keys.length === 0 ? [] : client.multicall({
          contracts: keys.map((orderKey) => ({
            address: this.config.reputationContract,
            abi: reputationStorageAbi,
            functionName: "refundedAmount",
            args: [orderKey],
          } as const)),
          allowFailure: false,
          batchSize: MULTICALL_BATCH_BYTES,
          blockNumber,
        }),
      ]);
      const { recovered, versionUnread } = await this.readRecoveries(client, recordValues, blockNumber);
      const records = new Map<string, ChainRecord>();
      keys.forEach((orderKey, index) => {
        records.set(orderKey.toLowerCase(), {
          record: recordValues[index]!,
          refundedAmount: refundValues[index]!,
          recovered: recovered ? recovered[index]! : null,
        });
      });
      return {
        block: blockNumber,
        keys: keys.map((orderKey) => orderKey.toLowerCase()),
        records,
        recoveriesRecorded: recovered !== null,
        versionUnread,
        applied: new Map(),
      };
    });
  }

  // One log query from just below the cursor to the tag head, then one
  // multicall at that head for the orders the new logs name (with the record
  // count, which must match). Nothing is read past the head when it has not
  // moved, and nothing is re-read for a log already applied. With `checkCount`
  // a pass that re-reads no order reads the record count on its own.
  private follow(
    previous: ChainProjection,
    checkCount = false,
  ): Promise<{ projection: ChainProjection; touched: string[]; countChecked: boolean; logsQueried: boolean }> {
    return this.observe("follow", async ({ client }) => {
      const head = (await client.getBlock({ blockTag: this.config.finalityTag })).number;
      const compareCount = async (blockNumber: bigint) => {
        const count = await client.readContract({
          address: this.config.reputationContract,
          abi: reputationStorageAbi,
          functionName: "getRecordCount",
          blockNumber,
        });
        if (count !== BigInt(previous.keys.length)) {
          throw new WalkRequired("the record count differs from the projection");
        }
      };
      if (head <= previous.block) {
        // A head behind the cursor (a lagging fallback) cannot answer for the projection.
        if (!checkCount || head < previous.block) {
          return { projection: previous, touched: [], countChecked: false, logsQueried: false };
        }
        await compareCount(head);
        return { projection: previous, touched: [], countChecked: true, logsQueried: false };
      }
      if (head - previous.block > MAX_FOLLOW_BLOCKS) {
        throw new WalkRequired("the log cursor is more than one log window behind");
      }
      const lowest = previous.block + 1n - REORG_MARGIN_BLOCKS;
      const fromBlock = lowest > 0n ? lowest : 0n;
      const logs = await loadLogsPaged<ReputationLog>({
        fromBlock,
        toBlock: head,
        maximumPageEvents: this.config.manifest.chainEvidencePolicy.payload.maximumLogPageEvents,
        load: (pageFrom, pageTo) => client.getLogs({
          address: this.config.reputationContract,
          events: reputationStorageEventsAbi,
          fromBlock: pageFrom,
          toBlock: pageTo,
        }) as Promise<ReputationLog[]>,
      });

      const applied = new Map<string, bigint>();
      const touched = new Set<string>();
      const registered: string[] = [];
      for (const log of logs) {
        if (log.blockNumber === null || log.blockHash === null || log.logIndex === null) {
          throw new WalkRequired("a reputation log has no block position");
        }
        const id = `${log.blockHash.toLowerCase()}:${log.logIndex}`;
        if (log.blockNumber > head - REORG_MARGIN_BLOCKS) applied.set(id, log.blockNumber);
        if (previous.applied.has(id)) continue;
        if (log.eventName === "Upgraded") throw new WalkRequired("the reputation contract was upgraded");
        const orderKey = log.args?.orderKey?.toLowerCase();
        if (!orderKey) throw new WalkRequired("a reputation log could not be decoded");
        if (
          log.eventName === "StandardOrderRegistered" &&
          !previous.records.has(orderKey) && !registered.includes(orderKey)
        ) registered.push(orderKey);
        if (!previous.records.has(orderKey) && !registered.includes(orderKey)) {
          throw new WalkRequired("a reputation log names an order the projection does not hold");
        }
        touched.add(orderKey);
      }
      // A recovery read that failed earlier is read again.
      if (previous.recoveriesRecorded) {
        for (const [orderKey, { record, recovered }] of previous.records) {
          if (recovered === null && recoveryApplies(record)) touched.add(orderKey);
        }
      }
      if (touched.size === 0) {
        if (checkCount) await compareCount(head);
        return { projection: { ...previous, block: head, applied }, touched: [], countChecked: checkCount, logsQueried: true };
      }

      const orderKeys = [...touched];
      const address = this.config.reputationContract;
      const perOrderReads = previous.recoveriesRecorded
        ? ["getRecord", "refundedAmount", "getRecovery"] as const
        : ["getRecord", "refundedAmount"] as const;
      const contracts = [
        { address, abi: reputationStorageAbi, functionName: "getRecordCount", args: [] },
        ...orderKeys.flatMap((orderKey) => perOrderReads.map((functionName) =>
          ({ address, abi: reputationStorageAbi, functionName, args: [orderKey as Hex] }))),
      ];
      const results = await client.multicall({
        contracts: contracts as never,
        allowFailure: true,
        batchSize: MULTICALL_BATCH_BYTES,
        blockNumber: head,
      }) as unknown as ReadonlyArray<{ status: "success"; result: unknown } | { status: "failure"; error: Error }>;
      const required = (index: number): unknown => {
        const result = results[index];
        if (!result) throw new Error("Public reputation multicall answered fewer results than requested");
        if (result.status === "failure") throw result.error;
        return result.result;
      };
      if (required(0) !== BigInt(previous.keys.length + registered.length)) {
        throw new WalkRequired("the record count differs from the projection");
      }
      const records = new Map(previous.records);
      orderKeys.forEach((orderKey, position) => {
        const at = 1 + position * perOrderReads.length;
        const record = required(at) as ChainRecordValue;
        if (record.orderKey.toLowerCase() !== orderKey) {
          throw new WalkRequired("a named order is not recorded at the head");
        }
        let recovered: boolean | null = null;
        if (previous.recoveriesRecorded) {
          const recovery = results[at + 2];
          recovered = !recoveryApplies(record)
            ? false
            : recovery?.status === "success"
              ? (recovery.result as readonly [bigint, Hex, Hex])[0] !== 0n
              : null;
        }
        records.set(orderKey, { record, refundedAmount: required(at + 1) as bigint, recovered });
      });
      return {
        projection: {
          block: head,
          keys: [...previous.keys, ...registered],
          records,
          recoveriesRecorded: previous.recoveriesRecorded,
          versionUnread: false,
          applied,
        },
        touched: orderKeys,
        countChecked: true,
        logsQueried: true,
      };
    });
  }

  // Buyer names are resolved for every eligible payer after a walk, hourly,
  // and after a failed resolution; otherwise only for the orders this refresh
  // read again. A failed resolution keeps the names already known.
  private async refreshBuyers(projection: ChainProjection, touched: readonly string[] | null): Promise<void> {
    const all = touched === null || this.buyersDue || Date.now() - this.buyersAt >= BUYER_REFRESH_INTERVAL_MS;
    const payers = [...new Set((all ? projection.keys : touched)
      .map((orderKey) => projection.records.get(orderKey)!.record)
      .filter((record) => record.reputationEligible)
      .map((record) => record.payer.toLowerCase()))] as Address[];
    if (payers.length === 0 && !all) return;
    const resolved = payers.length === 0
      ? new Map<string, BuyerIdentity>()
      : await this.resolveBuyers(payers, projection.block);
    if (!resolved) {
      this.buyersDue = true;
      return;
    }
    if (all) {
      this.buyers = resolved;
      this.buyersAt = Date.now();
      this.buyersDue = false;
    } else {
      for (const [payer, identity] of resolved) this.buyers.set(payer, identity);
    }
  }

  private async present(
    outcomes: OutcomeDescriptor[],
    projection: ChainProjection,
  ): Promise<ReputationSnapshot> {
    const chainRows = projection.keys.map((orderKey) => projection.records.get(orderKey)!);
    const settlementRows = await this.settlementRows(projection.keys as Hex[]);
    const settlementByOrder = new Map(settlementRows.map((row) => [
      row.order_key.toLowerCase(),
      /^0x[0-9a-f]{64}$/i.test(row.settlement_tx_hash ?? "")
        ? row.settlement_tx_hash as Hex
        : null,
    ]));
    const ordersByKey = new Map(settlementRows.map((row) => [row.order_key.toLowerCase(), row]));
    const byManifest = new Map(outcomes.map((outcome) => [outcome.listingManifestHash.toLowerCase(), outcome]));
    const records: ProjectedReputationRecord[] = chainRows.map(({ record, refundedAmount, recovered }) => {
      // A service contains multiple skills. Never infer a historical skill from
      // serviceId: a catalog refresh may retire or replace its original manifest.
      const candidate = ordersByKey.get(record.orderKey.toLowerCase());
      const order = candidate &&
        candidate.provider_agent_id === record.providerAgentId.toString() &&
        candidate.service_id?.toLowerCase() === record.serviceId.toLowerCase() &&
        candidate.listing_manifest_hash?.toLowerCase() === record.listingManifestHash.toLowerCase()
        ? candidate : undefined;
      const manifest = byManifest.get(record.listingManifestHash.toLowerCase());
      const outcome = manifest &&
        manifest.providerAgentId === record.providerAgentId.toString() &&
        manifest.serviceId.toLowerCase() === record.serviceId.toLowerCase()
        ? manifest : undefined;
      const buyer = this.buyers.get(record.payer.toLowerCase()) ?? { agentId: null, name: null };
      return {
        orderKey: record.orderKey,
        providerAgentId: record.providerAgentId.toString(),
        serviceId: record.serviceId,
        payer: record.payer,
        grossAmount: record.grossAmount,
        paidAt: record.paidAt,
        outcome: record.outcome,
        confirmation: record.confirmation,
        outcomeAttestationDelay: record.outcomeAttestationDelay,
        outcomeRecorded: record.outcomeRecorded,
        reputationEligible: record.reputationEligible,
        recovered,
        refundedAmount,
        settlementTransactionHash: settlementByOrder.get(record.orderKey.toLowerCase()) ?? null,
        buyerAgentId: buyer.agentId,
        buyerName: buyer.name,
        outcomeId: order?.outcome_id || outcome?.outcomeId || "unknown",
        serviceName: order?.service_name ?? "Unknown service",
        skillName: order?.skill_name ?? "Unknown skill",
      };
    });
    const providerIds = [...new Set(outcomes.map((item) => item.providerAgentId))];
    const serviceIds = [...new Set(outcomes.map((item) => item.serviceId))];
    return {
      providers: new Map(providerIds.map((id) => [
        id,
        presentReputation(
          records.filter((record) => record.providerAgentId === id),
          projection.block,
          projection.recoveriesRecorded,
        ),
      ])),
      services: new Map(serviceIds.map((id) => [
        id,
        presentReputation(
          records.filter((record) => record.serviceId.toLowerCase() === id.toLowerCase()),
          projection.block,
          projection.recoveriesRecorded,
        ),
      ])),
      safeBlock: projection.block.toString(),
    };
  }

  // Recoveries are read at the walk's block, only where that block's contract
  // records them, and only for the Failed records a recovery can attach to.
  // The answer is null when the contract does not record them or its version
  // cannot be read (versionUnread, so the next refresh walks again). A Failed
  // record whose own read fails is null, so only the figures that include it
  // become unknown until it is read again. Neither case fails the walk.
  private async readRecoveries(
    client: (typeof this.clients)[number]["client"],
    records: ReadonlyArray<ChainRecordValue>,
    blockNumber: bigint,
  ): Promise<{ recovered: Array<boolean | null> | null; versionUnread: boolean }> {
    try {
      const version = await client.readContract({
        address: this.config.reputationContract,
        abi: reputationStorageAbi,
        functionName: "version",
        blockNumber,
      });
      if (!supportsOrderRecoveries(version)) return { recovered: null, versionUnread: false };
    } catch {
      return { recovered: null, versionUnread: true };
    }
    const recovered: Array<boolean | null> = records.map(() => false);
    const failed = records.flatMap((record, index) => recoveryApplies(record) ? [index] : []);
    if (failed.length === 0) return { recovered, versionUnread: false };
    try {
      const results = await client.multicall({
        contracts: failed.map((index) => ({
          address: this.config.reputationContract,
          abi: reputationStorageAbi,
          functionName: "getRecovery",
          args: [records[index]!.orderKey],
        } as const)),
        allowFailure: true,
        batchSize: MULTICALL_BATCH_BYTES,
        blockNumber,
      });
      failed.forEach((recordIndex, position) => {
        const result = results[position];
        recovered[recordIndex] = result?.status === "success" ? result.result[0] !== 0n : null;
      });
    } catch {
      for (const index of failed) recovered[index] = null;
    }
    return { recovered, versionUnread: false };
  }

  private settlementRows(orderKeys: readonly Hex[]): Promise<SettlementRow[]> {
    if (orderKeys.length === 0) return Promise.resolve([]);
    return this.pool.query<SettlementRow>(
      `SELECT '0x'||encode(order_key,'hex') AS order_key,settlement_tx_hash,
              provider_agent_id,outcome_id,
              '0x'||encode(listing_manifest_hash,'hex') AS listing_manifest_hash,
              canonical_listing #>> '{commitment,payload,serviceId}' AS service_id,
              canonical_listing #>> '{presentation,serviceName}' AS service_name,
              canonical_listing #>> '{presentation,skillName}' AS skill_name
         FROM standard_orders
        WHERE encode(order_key,'hex')=ANY($1::text[])`,
      [orderKeys.map((key) => key.slice(2))],
    ).then((result) => result.rows, () => []);
  }

  /** Buyer identities for `payers` (lowercase) at `blockNumber`, or null when they could not be read. */
  private async resolveBuyers(
    payers: readonly Address[],
    blockNumber: bigint,
  ): Promise<Map<string, BuyerIdentity> | null> {
    try {
      return await this.observe("resolveBuyers", async ({ client }) => {
        const buyers = new Map<string, BuyerIdentity>(
          payers.map((payer) => [payer, { agentId: null, name: null }]),
        );
        const resolutions = await client.multicall({
          contracts: payers.map((payer) => ({
            address: this.addresses.agentIndex,
            abi: agentIndexAbi,
            functionName: "resolve",
            args: [payer],
          } as const)),
          batchSize: MULTICALL_BATCH_BYTES,
          blockNumber,
        });
        const found: Array<{ payer: Address; agentId: bigint }> = [];
        resolutions.forEach((resolution, index) => {
          if (resolution.status !== "success") return;
          const [agentId, isRegistered] = resolution.result;
          if (isRegistered) found.push({ payer: payers[index]!, agentId });
        });
        if (found.length === 0) return buyers;
        const uris = await client.multicall({
          contracts: found.map(({ agentId }) => ({
            address: this.addresses.identityRegistry,
            abi: identityRegistryAbi,
            functionName: "tokenURI",
            args: [agentId],
          } as const)),
          batchSize: MULTICALL_BATCH_BYTES,
          blockNumber,
        });
        found.forEach(({ payer, agentId }, index) => {
          const uri = uris[index];
          buyers.set(payer, {
            agentId: agentId.toString(),
            name: uri?.status === "success" ? inlineAgentName(uri.result) : null,
          });
        });
        return buyers;
      });
    } catch {
      return null;
    }
  }
}
