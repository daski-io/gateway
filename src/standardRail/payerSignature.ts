import { orderedRpcTransport } from "../rpc/orderedTransport.js";
import { clientNetworkKey } from "../http/edgeBoundary.js";
import {
  BaseError,
  ContractFunctionRevertedError,
  ExecutionRevertedError,
  RpcRequestError,
  createPublicClient,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  http,
  isErc6492Signature,
  parseAbi,
  parseSignature,
  recoverTypedDataAddress,
  type Address,
  type Chain,
  type Hex,
  type TypedData,
  type TypedDataDomain,
} from "viem";
import { withRpcFailover, type RpcEndpoint } from "../rpc/failover.js";
import { logger } from "../util/logger.js";
import { standardRailError, type StandardRailPhase } from "./errors.js";

/**
 * One payer-signature verifier for every site that authenticates a payer:
 * the payment pre-check, wallet actions and queries, and order actions.
 *
 * The EOA path is exactly the behaviour every site had before contract
 * accounts existed: a 65-byte low-s ECDSA signature that recovers to the
 * payer, evaluated offline. Anything else is a contract-account signature,
 * verified by the deployed contract's own `isValidSignature` through one
 * bounded, read-only `eth_call`. Signature bytes and typed data are never
 * logged; the one log line per outcome carries the outcome only.
 */

/** `0x` plus an even number of hex characters, at most this many bytes. */
export const PAYER_SIGNATURE_MAX_BYTES = 4_096;
export const PAYER_SIGNATURE_PATTERN = /^0x(?:[0-9a-fA-F]{2}){1,4096}$/;
export const ERC1271_MAGIC_VALUE = "0x1626ba7e";
export const CONTRACT_VERIFICATION_GAS = 1_000_000n;
/** Bound on the JSON-RPC response body of the verification call. */
export const CONTRACT_VERIFICATION_RESPONSE_MAX_BYTES = 16_384;
/** Process-wide concurrent contract verifications. */
export const CONTRACT_VERIFICATION_CONCURRENCY = 8;
/**
 * Contract verifications one requesting client may hold at once, so that no
 * single caller can occupy the verification lanes every caller shares. A
 * public IPv6 client is one caller per /64.
 */
export const CONTRACT_VERIFICATION_PER_CALLER = 2;
/**
 * Verification reads presented to the endpoint's pacing queue at once. Each
 * verification is a code lookup and then a call; with two reads presented,
 * two concurrent verifications advance together instead of one taking the
 * turn the other's call needs.
 */
export const CONTRACT_VERIFICATION_PRESENTED_READS = 2;
/** At most this many endpoints are tried: the primary and one failover. */
const CONTRACT_VERIFICATION_ENDPOINTS = 2;

export const PAYER_ACCOUNT_TYPES = ["eoa", "contract"] as const;
export type PayerAccountType = typeof PAYER_ACCOUNT_TYPES[number];

const HALF_CURVE_ORDER = BigInt(
  "0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0",
);

const erc1271Abi = parseAbi([
  "function isValidSignature(bytes32 hash,bytes signature) view returns (bytes4)",
]);

export interface PayerTypedData {
  domain: TypedDataDomain;
  types: TypedData;
  primaryType: string;
  message: Record<string, unknown>;
}

export interface PayerVerification {
  accountType: PayerAccountType;
  verifiedVia: "recovery" | "erc1271";
}

/** The subset of a viem public client the contract path uses. */
export interface ContractVerificationClient {
  getCode(args: { address: Address; blockTag: "latest"; signal?: AbortSignal; deadline?: number }): Promise<Hex | undefined>;
  call(args: { to: Address; data: Hex; gas: bigint; blockTag: "latest"; signal?: AbortSignal; deadline?: number }): Promise<{ data?: Hex | undefined }>;
}

export type ContractVerificationEndpoint = RpcEndpoint<ContractVerificationClient>;

export interface PayerSignatureVerifierOptions {
  accountTypes: readonly PayerAccountType[];
  /** One deadline covering the code lookup, the call, and one failover. */
  timeoutMs: number;
  endpoints: readonly ContractVerificationEndpoint[];
  semaphore?: ContractVerificationSemaphore;
  /**
   * Site-owned admission, charged before any RPC on the contract path and
   * counted whether or not the verification then succeeds. The EOA path never
   * calls it. The site context travels with it so a refusal names the field
   * and phase of the request it answers.
   */
  admit?: (args: { payer: Address; context?: VerifyPayerTypedDataArgs["context"] }) => Promise<void>;
  /**
   * The requesting client's key (the address the edge established), or
   * undefined outside a request. A client holding its share of contract
   * verifications is refused as unavailable before any admission or RPC.
   * Never the claimed payer: naming a victim must not lock that wallet out.
   */
  caller?: () => string | undefined;
  callerLimit?: ContractVerificationCallerLimit;
}

export interface VerifyPayerTypedDataArgs {
  payer: Address;
  typedData: PayerTypedData;
  signature: Hex;
  /** Error envelope for the site: the field named and the phase reported. */
  context?: { field?: string; phase?: StandardRailPhase };
}

export interface PayerSignatureVerifier {
  readonly accountTypes: readonly PayerAccountType[];
  verifyPayerTypedData(args: VerifyPayerTypedDataArgs): Promise<PayerVerification>;
}

export class ContractVerificationSemaphore {
  private active = 0;

  constructor(readonly limit: number) {}

  get inFlight(): number {
    return this.active;
  }

  tryAcquire(): (() => void) | null {
    if (this.active >= this.limit) return null;
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
    };
  }
}

export const sharedContractVerificationSemaphore =
  new ContractVerificationSemaphore(CONTRACT_VERIFICATION_CONCURRENCY);

/**
 * Contract verifications in flight per requesting client: an IPv4 address, or
 * a public IPv6 client's /64, which one host can rotate source addresses in.
 */
export class ContractVerificationCallerLimit {
  private readonly active = new Map<string, number>();

  constructor(readonly limit: number) {}

  inFlight(client: string): number {
    return this.active.get(clientNetworkKey(client)) ?? 0;
  }

  tryAcquire(client: string): (() => void) | null {
    const caller = clientNetworkKey(client);
    const held = this.active.get(caller) ?? 0;
    if (held >= this.limit) return null;
    this.active.set(caller, held + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.active.get(caller) ?? 1) - 1;
      if (remaining > 0) this.active.set(caller, remaining);
      else this.active.delete(caller);
    };
  }
}

export const sharedContractVerificationCallerLimit =
  new ContractVerificationCallerLimit(CONTRACT_VERIFICATION_PER_CALLER);

/** Explicit chain answers: never retried, never failed over. */
class ExplicitVerificationFailure extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "ExplicitVerificationFailure";
  }
}

class VerificationDeadlineExceeded extends Error {
  constructor() {
    super("deadline");
    this.name = "VerificationDeadlineExceeded";
  }
}

export function isPayerSignatureShape(value: unknown): value is Hex {
  return typeof value === "string" && PAYER_SIGNATURE_PATTERN.test(value);
}

function byteLength(value: Hex): number {
  return (value.length - 2) / 2;
}

function outcome(label: string, details: Record<string, unknown> = {}): void {
  // One metric per outcome; never the signature or the typed data.
  logger.info("payer signature verification", { outcome: label, ...details });
}

/**
 * A revert or other definitive node answer to the verification call, as
 * opposed to an endpoint that could not be reached or answered.
 */
export function isExplicitCallFailure(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false;
  const explicit = error.walk((cause) =>
    cause instanceof ExecutionRevertedError ||
    cause instanceof ContractFunctionRevertedError ||
    (cause instanceof RpcRequestError && (
      cause.code === ExecutionRevertedError.code ||
      /revert|out of gas|invalid opcode|invalid jump|stack (?:under|over)flow/i.test(cause.details ?? "")
    )),
  );
  return explicit !== null;
}

/**
 * Waits for a read that has already been sent, until the deadline. The caller
 * then aborts it, so it can still reject once nobody waits for it: it is
 * handled from the start, also when the deadline passed while it was sent. An
 * unhandled rejection would end the process.
 */
async function withinDeadline<T>(deadline: number, work: Promise<T>): Promise<T> {
  work.catch(() => undefined);
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new VerificationDeadlineExceeded();
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new VerificationDeadlineExceeded()), remaining);
    timer.unref();
  });
  try {
    return await Promise.race([work, expiry]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createPayerSignatureVerifier(
  options: PayerSignatureVerifierOptions,
): PayerSignatureVerifier {
  const accountTypes = [...new Set(options.accountTypes)];
  const contractAllowed = accountTypes.includes("contract");
  const semaphore = options.semaphore ?? sharedContractVerificationSemaphore;
  const callerLimit = options.callerLimit ?? sharedContractVerificationCallerLimit;
  const endpoints = options.endpoints.slice(0, CONTRACT_VERIFICATION_ENDPOINTS);

  const invalid = (context: VerifyPayerTypedDataArgs["context"], reason: string) =>
    standardRailError("SIGNATURE_INVALID", {
      field: context?.field,
      phase: context?.phase,
      message: "The payer signature is invalid",
      internalMessage: `payer signature invalid: ${reason}`,
    });

  async function eoaPath(args: VerifyPayerTypedDataArgs): Promise<PayerVerification | null> {
    if (byteLength(args.signature) !== 65) return null;
    try {
      const parsed = parseSignature(args.signature);
      if (BigInt(parsed.s) > HALF_CURVE_ORDER) return null;
      const recovered = await recoverTypedDataAddress({
        domain: args.typedData.domain,
        types: args.typedData.types,
        primaryType: args.typedData.primaryType,
        message: args.typedData.message,
        signature: args.signature,
      } as never);
      if (getAddress(recovered) !== getAddress(args.payer)) return null;
      return { accountType: "eoa", verifiedVia: "recovery" };
    } catch {
      // Not a recoverable ECDSA signature for this payer: the contract path decides.
      return null;
    }
  }

  const unavailable = (context: VerifyPayerTypedDataArgs["context"], internalMessage: string) =>
    standardRailError("SIGNATURE_VERIFICATION_UNAVAILABLE", {
      field: context?.field,
      phase: context?.phase,
      internalMessage,
    });

  async function contractPath(args: VerifyPayerTypedDataArgs): Promise<PayerVerification> {
    const context = args.context;
    if (!contractAllowed) {
      outcome("invalid", { reason: "eoa-only" });
      throw invalid(context, "signature does not recover to the payer and contract accounts are not enabled");
    }
    if (isErc6492Signature(args.signature)) {
      outcome("counterfactual");
      throw standardRailError("SIGNATURE_COUNTERFACTUAL_REJECTED", {
        field: context?.field,
        phase: context?.phase,
      });
    }
    const hash = hashTypedData({
      domain: args.typedData.domain,
      types: args.typedData.types,
      primaryType: args.typedData.primaryType,
      message: args.typedData.message,
    } as never);
    const payer = getAddress(args.payer);
    const caller = options.caller?.();
    const releaseCaller = caller === undefined ? () => undefined : callerLimit.tryAcquire(caller);
    if (!releaseCaller) {
      outcome("unavailable", { reason: "caller-limit" });
      throw unavailable(context, "the requesting client already holds its share of contract signature verifications");
    }
    try {
      if (options.admit) await options.admit({ payer, context });
      const release = semaphore.tryAcquire();
      if (!release) {
        outcome("busy");
        throw standardRailError("SIGNATURE_VERIFICATION_BUSY", {
          field: context?.field,
          phase: context?.phase,
        });
      }
      try {
        await verifyOnChain(payer, hash, args.signature);
      } catch (error) {
        if (error instanceof ExplicitVerificationFailure) {
          outcome("invalid", { reason: error.reason });
          throw invalid(context, error.reason);
        }
        // Every other failure, a refused or expired RPC queue wait included,
        // is the endpoint's, never the signature's: retryable, same signature.
        outcome("unavailable", {
          reason: error instanceof VerificationDeadlineExceeded ? "deadline" : "transport",
        });
        throw unavailable(context, error instanceof VerificationDeadlineExceeded
          ? "payer signature verification exceeded its deadline"
          : "payer signature verification failed on every endpoint");
      } finally {
        release();
      }
    } finally {
      releaseCaller();
    }
    outcome("verified", { accountType: "contract" });
    return { accountType: "contract", verifiedVia: "erc1271" };
  }

  async function verifyOnChain(payer: Address, hash: Hex, signature: Hex): Promise<void> {
    if (endpoints.length === 0) throw new Error("no verification endpoint");
    const deadline = Date.now() + options.timeoutMs;
    const data = encodeFunctionData({
      abi: erc1271Abi,
      functionName: "isValidSignature",
      args: [hash, signature],
    });
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new VerificationDeadlineExceeded()), options.timeoutMs);
    try {
      await withRpcFailover(endpoints, async ({ client }) => {
        if (Date.now() >= deadline) throw new VerificationDeadlineExceeded();
        const code = await withinDeadline(deadline, client.getCode({ address: payer, blockTag: "latest", signal: abort.signal, deadline }));
        if (!code || code === "0x") throw new ExplicitVerificationFailure("payer has no deployed code");
        let returned: Hex;
        try {
          const result = await withinDeadline(deadline, client.call({
            to: payer,
            data,
            gas: CONTRACT_VERIFICATION_GAS,
            blockTag: "latest",
            signal: abort.signal,
            deadline,
          }));
          returned = result.data ?? "0x";
        } catch (error) {
          if (error instanceof VerificationDeadlineExceeded) throw error;
          if (isExplicitCallFailure(error)) throw new ExplicitVerificationFailure("isValidSignature reverted");
          throw error;
        }
        if (byteLength(returned) !== 32 || !returned.toLowerCase().startsWith(ERC1271_MAGIC_VALUE)) {
          throw new ExplicitVerificationFailure("isValidSignature did not return the magic value");
        }
      }, {
        attempts: 1,
        baseDelayMs: 0,
        operation: "payerSignature.verify",
        terminal: (error) =>
          error instanceof ExplicitVerificationFailure || error instanceof VerificationDeadlineExceeded,
        onFallback: (detail) => {
          logger.warn("payer signature verification RPC fallback selected", detail);
        },
      });
    } finally { clearTimeout(timer); abort.abort(); }
  }

  return {
    accountTypes,
    async verifyPayerTypedData(args) {
      if (!isPayerSignatureShape(args.signature)) {
        outcome("invalid", { reason: "shape" });
        throw invalid(args.context, "signature shape or size");
      }
      const eoa = await eoaPath(args);
      if (eoa) {
        outcome("verified", { accountType: "eoa" });
        return eoa;
      }
      return contractPath(args);
    },
  };
}

/** Reads a whole HTTP body into memory, refusing bodies past `maxBytes`. */
async function readBoundedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);
  const declared = response.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
    await response.body.cancel().catch(() => undefined);
    throw new Error("RPC response exceeds the verification response bound");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    length += next.value.byteLength;
    if (length > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error("RPC response exceeds the verification response bound");
    }
    chunks.push(next.value);
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/**
 * A fetch for viem's http transport that bounds every response body, so a
 * verification endpoint can never hand the gateway more than the cap.
 */
export function boundedRpcFetch(maxBytes: number, fetchFn: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const response = await fetchFn(input, init);
    const body = await readBoundedBody(response, maxBytes);
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

/**
 * One verification endpoint over one JSON-RPC URL. Its client runs up to
 * CONTRACT_VERIFICATION_CONCURRENCY reads in parallel on the wire but presents
 * at most CONTRACT_VERIFICATION_PRESENTED_READS to the endpoint's shared
 * pacing queue, oldest verification first, as one ordinary client among the
 * others and behind every waiting proof read; it refuses at once a read it
 * could only queue behind its busy lanes. The contract path talks
 * to the node through viem's raw `request`, never through its `call` action:
 * the action layer follows an EIP-3668 `OffchainLookup` revert by fetching
 * the URLs the contract names with the process-global fetch (no byte bound,
 * no deadline) and calling the contract again with the answer, which lets a
 * payer contract make the gateway reach arbitrary hosts and pass
 * verification through that round-trip. `ccipRead: false` closes the action
 * layer as well, so neither path exists on this client.
 */
export function createContractVerificationEndpoint(args: {
  url: string;
  chain: Chain;
  timeoutMs: number;
  fetchFn?: typeof fetch;
  maxPerMinute?: number;
}): ContractVerificationEndpoint {
  const client = createPublicClient({
    chain: args.chain,
    ccipRead: false,
    transport: orderedRpcTransport(http(args.url, {
      retryCount: 0,
      timeout: args.timeoutMs,
      fetchFn: boundedRpcFetch(CONTRACT_VERIFICATION_RESPONSE_MAX_BYTES, args.fetchFn),
    }), {
      scope: args.url,
      maxPerMinute: args.maxPerMinute,
      concurrency: CONTRACT_VERIFICATION_CONCURRENCY,
      presented: CONTRACT_VERIFICATION_PRESENTED_READS,
      maxQueued: CONTRACT_VERIFICATION_CONCURRENCY,
      maxWaitMs: args.timeoutMs,
    }),
  });
  return {
    url: args.url,
    host: new URL(args.url).hostname,
    client: {
      async getCode({ address, signal, deadline }) {
        const code = await client.request({ method: "eth_getCode", params: [address, "latest"] }, { signal, deadline } as never);
        return typeof code === "string" ? code : undefined;
      },
      async call({ to, data, gas, signal, deadline }) {
        const returned = await client.request({
          method: "eth_call",
          params: [{ to, data, gas: `0x${gas.toString(16)}` }, "latest"],
        }, { signal, deadline } as never);
        return { data: typeof returned === "string" ? returned : undefined };
      },
    },
  };
}
