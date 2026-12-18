import {parseSandboxFacilitatorTransport} from "./standardRail/sandboxFacilitatorTransport.js";
import type { Network } from "@x402/core/types";
import {
  loadUsdcDomain,
  REVIEWED_USDC_DOMAINS,
  type UsdcDomainConfig,
} from "./payment/usdcDomain.js";
import { MEMORY_REPORT_INTERVAL_MS } from "./runtime/memoryReport.js";
import type { ChainId, Hex } from "./types.js";
import { isHexAddress } from "./util/evmValidation.js";
import { resolveFinalityTag, type FinalityTag } from "./util/finalityTag.js";

/**
 * Legacy Chainalysis sanctions oracle on Base mainnet.
 * Note: Chainalysis stopped updating its public sanctions oracle contracts in
 * March 2026, so designations and removals after that date are not reflected
 * on-chain. See also the Base mainnet pin in loadConfig().
 */
export const BASE_MAINNET_SANCTIONS_ORACLE =
  "0x3a91a31cb3dc49b4db9ce721f50a9d076c8d739b" as Hex;

export type SanctionsOracleMode = "production" | "mock";

export interface Config {
  dynamicServiceRegistrationEnabled: boolean;
  catalogOperatorToken: string | null;
  catalogRefreshIntervalMs: number;
  /**
   * Origins of hosted provider runtimes (HOSTED_PROVIDER_ORIGINS). A provider
   * whose registration's card origin is one of them can be approved by the
   * gateway itself (docs/provider-approvals.md); empty turns approvals off.
   */
  hostedProviderOrigins: string[];
  nodeEnv: string;
  port: number;
  edgeSecret: string | null;
  mcpEnabled: boolean;
  mcpPath: string;
  chainId: ChainId;
  network: "base" | "base-sepolia";
  /** Chain-read finality for registration evidence and marketplace reads:
   * testnet observes the `safe` tag, mainnet the `finalized` tag; `latest`
   * only off Base mainnet. */
  finalityTag: FinalityTag;
  x402Network: Network;
  databaseUrl: string;
  publicUrl: string;
  /** Public website origin for agent documentation; never the payment audience. */
  docsUrl: string;
  usdc: UsdcDomainConfig;
  sanctionsOracleAddress: Hex;
  sanctionsOracleMode: SanctionsOracleMode;
  marketplaceContracts: {
    identityRegistry: Hex;
    agentIndex: Hex;
    providerRegistry: Hex;
    serviceRegistry: Hex;
    validationRegistry: Hex;
    reputationStorage: Hex;
  };
  rpcReadMaxPerMinute: number;
  stateChangeGlobalMaxPerMinute: number;
  /** Each client network's purchases, uploads and order reads per minute. */
  paymentResourcePerClientPerMinute: number;
  publicReadMaxPerMinute: number;
  publicReadGlobalMaxPerMinute: number;
  shutdownGraceMs: number;
  /** How often a serving gateway logs its memory; 0 turns the report off. */
  memoryReportIntervalMs: number;
}

function integer(
  name: string,
  raw: string | undefined,
  fallback: number,
  options: { allowZero?: boolean; maximum?: number } = {},
): number {
  const value = Number(raw ?? fallback);
  const minimum = options.allowZero ? 0 : 1;
  const maximum = options.maximum ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function booleanValue(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${name} must be either 'true' or 'false'`);
}

// At least ten seconds keeps the report a low-volume line; at most a day stays
// within the timer range (a longer interval would fire continuously).
function memoryReportIntervalMs(raw: string | undefined): number {
  const value = integer("MEMORY_REPORT_INTERVAL_MS", raw, MEMORY_REPORT_INTERVAL_MS, {
    allowZero: true,
    maximum: 86_400_000,
  });
  if (value !== 0 && value < 10_000) {
    throw new Error("MEMORY_REPORT_INTERVAL_MS must be 0 (off) or at least 10000");
  }
  return value;
}

function chainId(raw: string | undefined): ChainId {
  const value = Number(raw ?? 84532);
  if (value !== 8453 && value !== 84532) throw new Error(`Unsupported chainId: ${value}`);
  return value;
}

// Testnet defaults to `safe` and Base mainnet to `finalized`; production sets
// CHAIN_FINALITY_TAG=safe since the owner decision of 2026-10-24.
// CHAIN_FINALITY_TAG overrides the default in either direction; `latest` is
// for the testnet rehearsal and refused on Base mainnet.
function finalityTag(
  raw: string | undefined,
  configuredChainId: ChainId,
): FinalityTag {
  return resolveFinalityTag(raw, configuredChainId);
}

function address(name: string, raw: string | undefined): Hex {
  if (!raw || !isHexAddress(raw)) throw new Error(`${name} must be a 20-byte hex address`);
  return raw.toLowerCase() as Hex;
}

function databaseUrl(raw: string | undefined): string {
  if (!raw) throw new Error("DATABASE_URL is required");
  const parsed = new URL(raw);
  if (
    !["postgres:", "postgresql:"].includes(parsed.protocol) ||
    !parsed.hostname || !parsed.username || parsed.pathname === "/"
  ) {
    throw new Error("DATABASE_URL must identify a PostgreSQL database and role");
  }
  return raw;
}

function httpUrl(name: string, raw: string | undefined, requireHttps: boolean): string {
  if (!raw) throw new Error(`${name} is required`);
  const parsed = new URL(raw);
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username || parsed.password ||
    (requireHttps && parsed.protocol !== "https:")
  ) {
    throw new Error(`${name} must be a credential-free ${requireHttps ? "HTTPS" : "HTTP(S)"} URL`);
  }
  return raw.replace(/\/$/, "");
}

function docsUrl(raw: string | undefined, configuredChainId: ChainId, production: boolean): string {
  const value = httpUrl("DOCS_URL", raw?.trim() ||
    (configuredChainId === 8453 ? "https://daski.io" : "https://sandbox.daski.io"), production);
  const parsed = new URL(value);
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error("DOCS_URL must be a bare website origin");
  }
  return parsed.origin;
}

function mcpPath(raw: string | undefined): string {
  const value = raw ?? "/mcp";
  if (
    !/^\/[A-Za-z0-9/_-]*$/.test(value) || value.includes("//") ||
    (value.length > 1 && value.endsWith("/"))
  ) throw new Error("MCP_PATH must be a normalized absolute URL path");
  return value;
}

function catalogOperatorToken(raw: string | undefined, enabled: boolean): string | null {
  const value = raw?.trim();
  if (!enabled && !value) return null;
  if (
    !value || value.length < 32 || value.length > 256 ||
    /[^\x21-\x7e]/.test(value)
  ) {
    throw new Error("CATALOG_OPERATOR_TOKEN must be 32-256 visible ASCII characters");
  }
  return value;
}

// Comma-separated bare HTTPS origins; empty or unset turns hosted provider
// approvals off. Each is kept as its URL origin (no trailing slash).
function hostedProviderOrigins(raw: string | undefined): string[] {
  const origins = (raw ?? "").split(",").map((value) => value.trim()).filter((value) => value !== "")
    .map((value) => {
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        throw new Error("HOSTED_PROVIDER_ORIGINS must list HTTPS origins");
      }
      if (
        url.protocol !== "https:" || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash
      ) throw new Error("HOSTED_PROVIDER_ORIGINS must list bare credential-free HTTPS origins");
      return url.origin;
    });
  return [...new Set(origins)];
}

function sanctionsMode(raw: string | undefined): SanctionsOracleMode {
  if (raw === undefined) return "production";
  if (raw === "production" || raw === "mock") return raw;
  throw new Error("SANCTIONS_ORACLE_MODE must be explicitly set to production or mock");
}

// The value Cloudflare adds to every request it forwards (X-Daski-Edge-Secret).
// Set, it is the proof that a public request came through the edge, and the
// client address is the one Cloudflare forwards (src/http/edgeBoundary.ts).
function edgeSecret(raw: string | undefined): string | null {
  const value = raw?.trim() ?? "";
  if (value === "") return null;
  if (value.length < 32) throw new Error("EDGE_SECRET must be at least 32 characters");
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Reject fixture transport configuration before any runtime mode or startup work.
  parseSandboxFacilitatorTransport(env);
  if (env.PAYMENT_RAIL !== undefined) {
    throw new Error("PAYMENT_RAIL is retired; the gateway always uses standard Exact-EVM");
  }
  if (env.CHAIN_MODE !== undefined && env.CHAIN_MODE !== "live") {
    throw new Error("The standard gateway supports only live chain evidence");
  }
  const nodeEnv = (env.NODE_ENV ?? "development").trim().toLowerCase();
  const production = nodeEnv === "production";
  if (production && !env.EDGE_SECRET) {
    throw new Error("EDGE_SECRET must be set in production: requests reach the gateway only through its edge");
  }
  const configuredChainId = chainId(env.CHAIN_ID);
  const oracleAddress = address("SANCTIONS_ORACLE_ADDRESS", env.SANCTIONS_ORACLE_ADDRESS);
  const oracleMode = sanctionsMode(env.SANCTIONS_ORACLE_MODE);
  if (configuredChainId === 8453 && oracleAddress !== BASE_MAINNET_SANCTIONS_ORACLE) {
    throw new Error(`Base mainnet SANCTIONS_ORACLE_ADDRESS must be ${BASE_MAINNET_SANCTIONS_ORACLE}`);
  }
  if (configuredChainId === 8453 && (oracleMode !== "production" || !production)) {
    throw new Error("Base mainnet requires production sanctions screening and NODE_ENV=production");
  }
  if (production && oracleMode === "mock") {
    throw new Error("SANCTIONS_ORACLE_MODE=mock is forbidden in production");
  }
  const tokenAddress = address(
    "USDC_ADDRESS",
    env.USDC_ADDRESS ?? REVIEWED_USDC_DOMAINS[configuredChainId].address,
  );
  const dynamicServiceRegistrationEnabled = booleanValue(
    "DYNAMIC_SERVICE_REGISTRATION_ENABLED",
    env.DYNAMIC_SERVICE_REGISTRATION_ENABLED,
    true,
  );
  return {
    nodeEnv,
    port: integer("PORT", env.PORT, 3000, { maximum: 65535 }),
    edgeSecret: edgeSecret(env.EDGE_SECRET),
    mcpEnabled: booleanValue("MCP_ENABLED", env.MCP_ENABLED, true),
    mcpPath: mcpPath(env.MCP_PATH),
    chainId: configuredChainId,
    network: configuredChainId === 8453 ? "base" : "base-sepolia",
    finalityTag: finalityTag(env.CHAIN_FINALITY_TAG, configuredChainId),
    x402Network: `eip155:${configuredChainId}`,
    dynamicServiceRegistrationEnabled,
    catalogOperatorToken: catalogOperatorToken(
      env.CATALOG_OPERATOR_TOKEN,
      dynamicServiceRegistrationEnabled,
    ),
    // Below the 300-second §10 purchase-freshness fence, so steady-state
    // checkout does not depend on the synchronous fallback refresh.
    catalogRefreshIntervalMs: integer(
      "CATALOG_REFRESH_INTERVAL_MS", env.CATALOG_REFRESH_INTERVAL_MS, 240_000,
    ),
    hostedProviderOrigins: hostedProviderOrigins(env.HOSTED_PROVIDER_ORIGINS),
    databaseUrl: databaseUrl(env.DATABASE_URL),
    publicUrl: httpUrl("PUBLIC_URL", env.PUBLIC_URL, production),
    docsUrl: docsUrl(env.DOCS_URL, configuredChainId, production),
    usdc: loadUsdcDomain({ chainId: configuredChainId, address: tokenAddress, env }),
    sanctionsOracleAddress: oracleAddress,
    sanctionsOracleMode: oracleMode,
    marketplaceContracts: {
      identityRegistry: address("IDENTITY_REGISTRY_ADDRESS", env.IDENTITY_REGISTRY_ADDRESS),
      agentIndex: address("AGENT_INDEX_ADDRESS", env.AGENT_INDEX_ADDRESS),
      providerRegistry: address("PROVIDER_REGISTRY_ADDRESS", env.PROVIDER_REGISTRY_ADDRESS),
      serviceRegistry: address("SERVICE_REGISTRY_ADDRESS", env.SERVICE_REGISTRY_ADDRESS),
      validationRegistry: address(
        "VALIDATION_REGISTRY_ADDRESS",
        env.VALIDATION_REGISTRY_ADDRESS,
      ),
      reputationStorage: address(
        "REPUTATION_STORAGE_ADDRESS",
        env.REPUTATION_STORAGE_ADDRESS,
      ),
    },
    rpcReadMaxPerMinute: integer("RPC_READ_MAX_PER_MINUTE", env.RPC_READ_MAX_PER_MINUTE, 300),
    // Customer limits sized for real volume: an agent watching a few orders
    // from one address, or many agents at once, stays well inside them.
    stateChangeGlobalMaxPerMinute: integer(
      "STATE_CHANGE_GLOBAL_MAX_PER_MINUTE",
      env.STATE_CHANGE_GLOBAL_MAX_PER_MINUTE,
      3000,
    ),
    paymentResourcePerClientPerMinute: integer(
      "PAYMENT_RESOURCE_PER_CLIENT_PER_MINUTE",
      env.PAYMENT_RESOURCE_PER_CLIENT_PER_MINUTE,
      300,
    ),
    publicReadMaxPerMinute: integer("PUBLIC_READ_MAX_PER_MINUTE", env.PUBLIC_READ_MAX_PER_MINUTE, 600),
    publicReadGlobalMaxPerMinute: integer(
      "PUBLIC_READ_GLOBAL_MAX_PER_MINUTE",
      env.PUBLIC_READ_GLOBAL_MAX_PER_MINUTE,
      6000,
    ),
    shutdownGraceMs: integer("SHUTDOWN_GRACE_MS", env.SHUTDOWN_GRACE_MS, 25_000),
    memoryReportIntervalMs: memoryReportIntervalMs(env.MEMORY_REPORT_INTERVAL_MS),
  };
}
