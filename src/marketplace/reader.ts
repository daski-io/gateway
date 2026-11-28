import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  createPublicClient,
  getAddress,
  zeroHash,
  type Address,
  type Chain,
  type Hex,
} from "viem";
import type { Config } from "../config.js";
import { withRpcFailover } from "../rpc/failover.js";
import { logger } from "../util/logger.js";
import type { FinalityTag } from "../util/finalityTag.js";
import { orderedRpcTransport } from "../rpc/orderedTransport.js";
import { rpcReadTransport } from "../rpc/readTransport.js";
import {
  agentIndexAbi,
  reputationStorageAbi,
  identityRegistryAbi,
  providerRegistryAbi,
  serviceRegistryAbi,
} from "./abis.js";
import { supportsOrderRecoveries } from "./recoveryVersion.js";

interface MarketplaceAddresses {
  identityRegistry: Address;
  agentIndex: Address;
  providerRegistry: Address;
  serviceRegistry: Address;
  validationRegistry: Address;
  reputationStorage: Address;
}

export interface MarketplaceChainReader {
  readonly addresses: MarketplaceAddresses;
  resolveWallet(wallet: Address): Promise<{ agentId: string; found: boolean }>;
  listProviders(offset: number, limit: number): Promise<unknown>;
  getProvider(agentId: bigint): Promise<unknown>;
  /** The agent's registration file URI (identity registry `tokenURI`): one read, never cached. */
  getAgentUri(agentId: bigint): Promise<string>;
  getService(serviceId: Hex): Promise<MarketplaceServiceRecord>;
  /**
   * The registry facts a registration's refresh checks, observed live at one
   * block of the configured finality tag: the provider's active flag, owner
   * and agent wallet, and the service's row. One block read and one
   * multicall; no reputation statistics, service list or registration file.
   * An unknown provider, agent or service is a MarketplaceNotFoundError.
   */
  getRegistrationAuthority(agentId: bigint, serviceId: Hex): Promise<MarketplaceRegistrationAuthority>;
  /**
   * How many of the provider's or service's Failed orders were later
   * recovered, at `safeBlock`; null when that block's reputation contract
   * does not record recoveries or the read fails. Never rejects.
   */
  readRecovered(figure: RecoveredFigure, safeBlock: bigint): Promise<string | null>;
}

/** A service's registry row, without its reputation statistics. */
export interface MarketplaceServiceRow {
  providerAgentId: string;
  serviceId: Hex;
  serviceSlug: string;
  version: string;
  serviceUri: string;
  serviceWallet: Address;
  createdAt: string;
  active: boolean;
}

export interface MarketplaceServiceRecord extends MarketplaceServiceRow {
  standardReputation: ReturnType<typeof serviceStats> & { safeBlock: string };
}

export interface MarketplaceRegistrationAuthority {
  /** The block of the configured finality tag every fact was read at. */
  blockNumber: string;
  provider: {
    agentId: string;
    active: boolean;
    identity: { owner: Address; agentWallet: Address };
  };
  service: MarketplaceServiceRow;
}

export type RecoveredFigure =
  | { kind: "provider"; agentId: bigint }
  | { kind: "service"; serviceId: Hex };

/**
 * A public presentation's reputation block with its additive `recovered`
 * figure. Only public views call this: the registry reads that registration,
 * authority and checkout depend on never carry it. It is read after them, at
 * the block's own safe block, and is null when unsupported, unreadable or
 * without a safe block; it never fails the presentation.
 */
export async function withRecovered<Block extends object>(
  reader: Pick<MarketplaceChainReader, "readRecovered">,
  figure: RecoveredFigure,
  block: Block,
): Promise<Block & { recovered: string | null }> {
  const { safeBlock } = block as { safeBlock?: unknown };
  let recovered: string | null = null;
  if (typeof safeBlock === "string" && /^(0|[1-9]\d{0,77})$/.test(safeBlock)) {
    try {
      recovered = await reader.readRecovered(figure, BigInt(safeBlock));
    } catch {
      recovered = null;
    }
  }
  return { ...block, recovered };
}

export type MarketplaceNotFoundKind = "provider" | "service" | "agent";

const NOT_FOUND_MESSAGES: Record<MarketplaceNotFoundKind, (id: string) => string> = {
  provider: (id) => `No provider is registered under id ${id}`,
  service: (id) => `No service is registered under id ${id}`,
  agent: (id) => `No ERC-8004 agent exists under id ${id}`,
};

// An unknown id is the registry's answer, not an outage: the failover never
// retries it and callers map it to a not-found response.
export class MarketplaceNotFoundError extends Error {
  readonly kind: MarketplaceNotFoundKind;
  readonly id: string;

  constructor(kind: MarketplaceNotFoundKind, id: string, options?: { cause?: unknown }) {
    super(NOT_FOUND_MESSAGES[kind](id), options);
    this.name = "MarketplaceNotFoundError";
    this.kind = kind;
    this.id = id;
  }
}

// The existence-asserting getters answer an unknown id with a deterministic
// revert (`require(..., "not registered")`, `require(..., "service not
// found")`, ERC-721 `ownerOf`/`tokenURI` on a missing token). viem surfaces
// one as a ContractFunctionExecutionError whose cause chain carries a
// ContractFunctionRevertedError holding the revert data the node returned.
// That data is required: viem files a node-side -32603 fault under the same
// class but without data, and that must keep failing over as a chain read.
export function isContractRevert(error: unknown): boolean {
  if (!(error instanceof ContractFunctionExecutionError)) return false;
  const revert = error.walk((cause) => cause instanceof ContractFunctionRevertedError);
  return revert instanceof ContractFunctionRevertedError
    && revert.raw !== undefined
    && revert.raw !== "0x";
}

async function notFoundOnRevert<Result>(
  kind: MarketplaceNotFoundKind,
  id: string,
  read: () => Promise<Result>,
): Promise<Result> {
  try {
    return await read();
  } catch (error) {
    if (isContractRevert(error)) throw new MarketplaceNotFoundError(kind, id, { cause: error });
    throw error;
  }
}

/** One multicall result: its value, not-found for a revert, or the failure. */
function settled<Result>(
  kind: MarketplaceNotFoundKind,
  id: string,
  result: { status: "success"; result: Result } | { status: "failure"; error: Error },
): Result {
  if (result.status === "success") return result.result;
  if (isContractRevert(result.error)) {
    throw new MarketplaceNotFoundError(kind, id, { cause: result.error });
  }
  throw result.error;
}

function serviceRow(
  serviceId: Hex,
  service: {
    providerAgentId: bigint;
    serviceId: Hex;
    serviceSlug: string;
    version: string;
    serviceURI: string;
    serviceWallet: Address;
    createdAt: bigint;
    active: boolean;
  },
): MarketplaceServiceRow {
  // A registry that answers an unknown id with an empty row instead of a
  // revert still means the service does not exist.
  if (service.serviceId === zeroHash) throw new MarketplaceNotFoundError("service", serviceId);
  return {
    providerAgentId: service.providerAgentId.toString(),
    serviceId: service.serviceId,
    serviceSlug: service.serviceSlug,
    version: service.version,
    serviceUri: service.serviceURI,
    serviceWallet: service.serviceWallet,
    createdAt: service.createdAt.toString(),
    active: service.active,
  };
}

function identity(value: readonly [Address, Address, string]) {
  return { owner: value[0], agentWallet: value[1], agentUri: value[2] };
}

function providerStats(value: readonly [bigint, bigint, bigint, bigint, bigint, bigint]) {
  return {
    completed: value[0].toString(),
    failed: value[1].toString(),
    canceled: value[2].toString(),
    confirmed: value[3].toString(),
    notConfirmed: value[4].toString(),
    transactions: value[5].toString(),
  };
}

function serviceStats(value: readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint]) {
  return {
    completed: value[0].toString(),
    failed: value[1].toString(),
    canceled: value[2].toString(),
    confirmed: value[3].toString(),
    notConfirmed: value[4].toString(),
    refundedAmount: value[5].toString(),
    transactions: value[6].toString(),
  };
}

export class ViemMarketplaceChainReader implements MarketplaceChainReader {
  readonly addresses: MarketplaceAddresses;
  private readonly clients;
  // Registry reads observe the configured finality tag (testnet `safe`,
  // mainnet `finalized`); reputation reads stay on `safe` everywhere.
  private readonly finalityTag: FinalityTag;

  constructor(
    config: Pick<Config, "marketplaceContracts" | "finalityTag"> & Partial<Pick<Config, "rpcReadMaxPerMinute">>,
    rpcUrls: readonly [string, ...string[]],
    chain: Chain,
  ) {
    this.finalityTag = config.finalityTag;
    this.addresses = Object.fromEntries(
      Object.entries(config.marketplaceContracts).map(([key, value]) => [key, getAddress(value)]),
    ) as unknown as MarketplaceAddresses;
    // Registry reads refresh caches off the request path, so each selected
    // endpoint serializes its calls while explicit failover owns whole-read retries.
    this.clients = rpcUrls.map((url) => ({
      url,
      host: new URL(url).hostname,
      client: createPublicClient({
        chain,
        transport: orderedRpcTransport(rpcReadTransport(url), {
          scope: url, maxPerMinute: config.rpcReadMaxPerMinute,
        }),
      }),
    }));
  }

  private observe<Result>(
    operation: string,
    work: (endpoint: (typeof this.clients)[number]) => Promise<Result>,
  ): Promise<Result> {
    return withRpcFailover(this.clients, work, {
      operation: "marketplace." + operation,
      terminal: (error) => error instanceof MarketplaceNotFoundError,
      onFallback: (detail) => {
        logger.warn("marketplace RPC fallback selected", detail);
      },
    });
  }

  async resolveWallet(wallet: Address): Promise<{ agentId: string; found: boolean }> {
    const [agentId, found] = await this.observe("resolveWallet", ({ client }) => client.readContract({
      address: this.addresses.agentIndex,
      abi: agentIndexAbi,
      functionName: "resolve",
      args: [wallet],
    }));
    return { agentId: agentId.toString(), found };
  }

  async getAgentUri(agentId: bigint): Promise<string> {
    return this.observe("getAgentUri", ({ client }) => notFoundOnRevert("agent", agentId.toString(), () =>
      client.readContract({
        address: this.addresses.identityRegistry,
        abi: identityRegistryAbi,
        functionName: "tokenURI",
        args: [agentId],
      })));
  }

  private async getIdentity(
    client: (typeof this.clients)[number]["client"],
    agentId: bigint,
    blockNumber: bigint,
  ) {
    const [owner, agentWallet, agentUri] = await notFoundOnRevert(
      "agent",
      agentId.toString(),
      () => Promise.all([
        client.readContract({
          address: this.addresses.identityRegistry,
          abi: identityRegistryAbi,
          functionName: "ownerOf",
          args: [agentId],
          blockNumber,
        }),
        client.readContract({
          address: this.addresses.identityRegistry,
          abi: identityRegistryAbi,
          functionName: "getAgentWallet",
          args: [agentId],
          blockNumber,
        }),
        client.readContract({
          address: this.addresses.identityRegistry,
          abi: identityRegistryAbi,
          functionName: "tokenURI",
          args: [agentId],
          blockNumber,
        }),
      ]),
    );
    return identity([owner, agentWallet, agentUri]);
  }

  async listProviders(offset: number, limit: number): Promise<unknown> {
    return this.observe("listProviders", async ({ client }) => {
      const blockNumber = (await client.getBlock({ blockTag: this.finalityTag })).number;
      const [total, ids] = await Promise.all([
        client.readContract({
          address: this.addresses.providerRegistry,
          abi: providerRegistryAbi,
          functionName: "getProviderCount",
          blockNumber,
        }),
        client.readContract({
          address: this.addresses.providerRegistry,
          abi: providerRegistryAbi,
          functionName: "getProviderIdsPaginated",
          args: [BigInt(offset), BigInt(limit)],
          blockNumber,
        }),
      ]);
      const providers = [];
      // Each summary performs several ordered reads. Keep the maximum page
      // below the client's queue bound without changing its pinned block.
      for (let start = 0; start < ids.length; start += 8) {
        providers.push(...await Promise.all(ids.slice(start, start + 8).map(agentId =>
          this.providerSummary(client, agentId, blockNumber))));
      }
      return { offset, limit, total: total.toString(), providers, finalizedBlock: blockNumber.toString() };
    });
  }

  private async providerSummary(
    client: (typeof this.clients)[number]["client"],
    agentId: bigint,
    blockNumber: bigint,
  ) {
    const registration = notFoundOnRevert("provider", agentId.toString(), () => client.readContract({
      address: this.addresses.providerRegistry,
      abi: providerRegistryAbi,
      functionName: "getProvider",
      args: [agentId],
      blockNumber,
    }));
    const [provider, agent] = await Promise.all([
      registration,
      this.getIdentity(client, agentId, blockNumber),
    ]).catch(async (error: unknown) => {
      // An unknown id makes both registries revert; whichever read settles
      // first, the provider registry's verdict is the one to report.
      if (error instanceof MarketplaceNotFoundError && error.kind === "agent") await registration;
      throw error;
    });
    return {
      agentId: provider.agentId.toString(),
      registrationTime: provider.registrationTime.toString(),
      active: provider.isActive,
      identity: agent,
    };
  }

  async getProvider(agentId: bigint): Promise<unknown> {
    return this.observe("getProvider", async ({ client }) => {
      const [finalizedBlock, safeBlock] = await Promise.all([
        client.getBlock({ blockTag: this.finalityTag }),
        client.getBlock({ blockTag: "safe" }),
      ]);
      const blockNumber = finalizedBlock.number;
      const [provider, serviceCount, serviceIds, reputation] = await Promise.all([
        this.providerSummary(client, agentId, blockNumber),
        client.readContract({
          address: this.addresses.serviceRegistry,
          abi: serviceRegistryAbi,
          functionName: "getServiceCountByProvider",
          args: [agentId],
          blockNumber,
        }),
        client.readContract({
          address: this.addresses.serviceRegistry,
          abi: serviceRegistryAbi,
          functionName: "getServicesByProviderPaginated",
          args: [agentId, 0n, 100n],
          blockNumber,
        }),
        client.readContract({
          address: this.addresses.reputationStorage,
          abi: reputationStorageAbi,
          functionName: "getProviderStats",
          args: [agentId],
          blockNumber: safeBlock.number,
        }),
      ]);
      return {
        ...provider as object,
        serviceCount: serviceCount.toString(),
        serviceIds,
        standardReputation: { ...providerStats(reputation), safeBlock: safeBlock.number.toString() },
      };
    });
  }

  async getService(serviceId: Hex): Promise<MarketplaceServiceRecord> {
    return this.observe("getService", async ({ client }) => {
      const [finalizedBlock, safeBlock] = await Promise.all([
        client.getBlock({ blockTag: this.finalityTag }),
        client.getBlock({ blockTag: "safe" }),
      ]);
      const [service, reputation] = await Promise.all([
        notFoundOnRevert("service", serviceId, () => client.readContract({
          address: this.addresses.serviceRegistry,
          abi: serviceRegistryAbi,
          functionName: "getService",
          args: [serviceId],
          blockNumber: finalizedBlock.number,
        })),
        client.readContract({
          address: this.addresses.reputationStorage,
          abi: reputationStorageAbi,
          functionName: "getServiceStats",
          args: [serviceId],
          blockNumber: safeBlock.number,
        }),
      ]);
      return {
        ...serviceRow(serviceId, service),
        standardReputation: { ...serviceStats(reputation), safeBlock: safeBlock.number.toString() },
      };
    });
  }

  // The catalog refresh reads every active registration every 240 seconds
  // and checks only these facts. getProvider and getService serve public
  // views too, so together they read 13 times: both finality blocks twice,
  // the reputation statistics, the provider's service list and its
  // registration file. Here one block read pins one Multicall3 call (one
  // eth_call, however many calls it carries) to the same block.
  async getRegistrationAuthority(
    agentId: bigint,
    serviceId: Hex,
  ): Promise<MarketplaceRegistrationAuthority> {
    return this.observe("getRegistrationAuthority", async ({ client }) => {
      const blockNumber = (await client.getBlock({ blockTag: this.finalityTag })).number;
      const results = await client.multicall({
        contracts: [
          {
            address: this.addresses.serviceRegistry,
            abi: serviceRegistryAbi,
            functionName: "getService",
            args: [serviceId],
          },
          {
            address: this.addresses.providerRegistry,
            abi: providerRegistryAbi,
            functionName: "getProvider",
            args: [agentId],
          },
          {
            address: this.addresses.identityRegistry,
            abi: identityRegistryAbi,
            functionName: "ownerOf",
            args: [agentId],
          },
          {
            address: this.addresses.identityRegistry,
            abi: identityRegistryAbi,
            functionName: "getAgentWallet",
            args: [agentId],
          },
        ] as const,
        allowFailure: true,
        // One eth_call whatever the calldata size.
        batchSize: 0,
        blockNumber,
      });
      // A request that failed as a whole reports its one error for every
      // call: that is the endpoint's failure, never an answer about an id.
      const [first] = results;
      if (results.every((result) => result.status === "failure" && result.error === first.error)) {
        throw first.error;
      }
      // Each call reverts on its own for an unknown id, as the single reads
      // do; the service's verdict comes first, then the provider registry's.
      const [service, provider, owner, agentWallet] = results;
      const row = serviceRow(serviceId, settled("service", serviceId, service));
      const registration = settled("provider", agentId.toString(), provider);
      return {
        blockNumber: blockNumber.toString(),
        provider: {
          agentId: registration.agentId.toString(),
          active: registration.isActive,
          identity: {
            owner: settled("agent", agentId.toString(), owner),
            agentWallet: settled("agent", agentId.toString(), agentWallet),
          },
        },
        service: row,
      };
    });
  }

  // The recovered figure is additive and read only for public presentation,
  // never by the registry reads above. It is its own observation at the safe
  // block of the stats it accompanies, in one batch with the contract version
  // that decides whether that block records recoveries at all. Any failure
  // answers null after at most one attempt per endpoint and no backoff.
  async readRecovered(figure: RecoveredFigure, safeBlock: bigint): Promise<string | null> {
    const counter = figure.kind === "provider"
      ? { functionName: "recoveredCount", args: [figure.agentId] } as const
      : { functionName: "recoveredByService", args: [figure.serviceId] } as const;
    try {
      return await withRpcFailover(this.clients, async ({ client }) => {
        const [version, recovered] = await client.multicall({
          contracts: [
            { address: this.addresses.reputationStorage, abi: reputationStorageAbi, functionName: "version" },
            { address: this.addresses.reputationStorage, abi: reputationStorageAbi, ...counter },
          ],
          allowFailure: true,
          blockNumber: safeBlock,
        });
        if (version.status === "failure") throw version.error;
        if (!supportsOrderRecoveries(version.result)) return null;
        if (recovered.status === "failure") throw recovered.error;
        return recovered.result.toString();
      }, { attempts: 1, terminal: isContractRevert, operation: "marketplace.readRecovered" });
    } catch {
      return null;
    }
  }
}
