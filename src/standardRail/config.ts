import {parseSandboxFacilitatorTransport,type SandboxFacilitatorTransport} from "./sandboxFacilitatorTransport.js";
import { parseCommerceBaseline, parseTargetEpochs, type CommerceBaseline } from "./releaseBaseline.js";
import { createHash } from "node:crypto";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { getAddress, keccak256, type Address, type Hex } from "viem";
import { assertNoDuplicateJsonKeys } from "./canonical.js";
import { PAYER_ACCOUNT_TYPES, type PayerAccountType } from "./payerSignature.js";
import { resolveFinalityTag, type FinalityTag } from "../util/finalityTag.js";
import { loadGatewaySigners, type GatewaySigners } from "./signer.js";
import { OFAC_SDN_XML_URL, SANCTIONS_LIST_LIMITS } from "./sanctionsList.js";
import type { StandardRailManifest } from "./types.js";

export interface StandardRailConfig {
  rpcReadMaxPerMinute?: number;
  sandboxFacilitatorTransport?: SandboxFacilitatorTransport;
  commerceBaseline?: CommerceBaseline;
  assetActionTargetEpochs?: Record<string, number>;
  localPrerequisites?: ReadonlySet<string>;
  environment: string;
  migrationDatabaseUrl: string;
  gatewayAudience: string;
  facilitatorBaseUrl: string;
  facilitatorApiKeyId: string;
  facilitatorApiKeySecret: string;
  evidenceRpcUrls: readonly [string, ...string[]];
  encryptionKey: Buffer;
  /** identity: protocol artifacts, receipts, reputation permits; sender: release and relayer transactions. */
  signers: GatewaySigners;
  trustedSigners: ReadonlyMap<string, readonly Address[]>;
  manifest: StandardRailManifest;
  splitterFactoryRuntimeCodeHash: Hex;
  splitterCreationCodeHash: Hex;
  /** First-class deployment policy for dynamically registered listings —
   *  every splitter the registration flow prepares embeds these values. */
  dynamicListingPolicy: {
    splitterFactory: Address;
    daskiCommissionReceiver: Address;
    commissionBps: number;
    splitterCreationCode: Hex;
  };
  /** Sanctions screening pins applied to every dynamic listing. */
  screeningPolicy: {
    sanctionsOracle: Address;
    sanctionsOracleRuntimeCodeHash: Hex;
  };
  /**
   * The OFAC SDN list screened beside the oracle, which stopped updating after
   * March 18, 2026 (docs/sanctions-screening.md).
   */
  sanctionsList: {
    url: string;
    refreshIntervalMs: number;
    /** A list OFAC has not confirmed for longer refuses screening. */
    maxAgeMs: number;
  };
  finalityConfirmations: number;
  facilitatorTimeoutMs: number;
  dispatchTimeoutMs: number;
  leaseSeconds: number;
  recoveryIntervalMs: number;
  /** Servicing admissions and the Privy signer attachment check. */
  readinessIntervalMs: number;
  /**
   * The token, screening oracle, facilitator and rail checks behind
   * /health/ready. Deposits, releases and screening prove these again when
   * they use them, so this cadence only spares RPC quota.
   */
  dependencyCheckIntervalMs: number;
  /** Background refresh cadence of the public reputation projection. */
  chainProjectionRefreshMs: number;
  validAfterBackstopSeconds: number;
  challengeTtlSeconds: number;
  orderReadCapTtlSeconds: number;
  cursorKeyRing: { activeKeyId: string; keys: ReadonlyMap<string, Buffer> };
  reputationContract: Address;
  easAddress: Address;
  reputationOutcomeSchemaUid: Hex;
  reputationConfirmationSchemaUid: Hex;
  reputationRetryDelaysSeconds: readonly [number, number, number, number];
  reputationPermitTtlSeconds: number;
  reputationMaxFeePerGasWei: bigint;
  reputationMaxPriorityFeePerGasWei: bigint;
  reputationRegisterGasLimit: bigint;
  reputationConfirmationGasLimit: bigint;
  confirmationDeadlineSeconds: number;
  confirmationCircleExecutionQualified: boolean;
  /** Sponsored attestations per order; sponsored revocations have their own constant. */
  confirmationMaxPerOrder: number;
  confirmationMaxPerPayerPerDay: number;
  confirmationMaxGlobalPerDay: number;
  /** Payer account types whose signatures are accepted (PAYER_ACCOUNT_TYPES). */
  payerAccountTypes: readonly PayerAccountType[];
  /**
   * The block tag read as final by confirmation state, order-history
   * reputation reads, and relayer nonce recovery (CHAIN_FINALITY_TAG: `safe`
   * on testnet, `finalized` on Base mainnet; `latest` only off Base mainnet).
   */
  finalityTag: FinalityTag;
  /** One deadline for a contract-account verification: code lookup, call, one failover. */
  payerSignatureVerifyTimeoutMs: number;
  ownerSwaps: {
    enabled: boolean;
    perProviderPerDay: number;
  };
  abuse: {
    walletChallengesPerClientPerMinute: number;
    walletChallengesGlobalPerMinute: number;
    walletChallengesOutstandingGlobal: number;
    /** On-chain (contract-wallet) signature verifications per minute, all clients together: each is one RPC call. */
    signatureVerificationsGlobalPerMinute: number;
    protectedReadsPerPayerPerMinute: number;
    assetListsPerPayerPerMinute: number;
    assetStateChangesPerPayerPerMinute: number;
    federationGlobalConcurrency: number;
    federationPerProviderConcurrency: number;
    federationMaxProviders: number;
    federationPerProviderPerMinute: number;
    federationGlobalPerMinute: number;
  };
}

const DEFAULTS = {
  payerSignatureVerifyTimeoutMs: 5_000,
  ownerSwapsPerProviderPerDay: 50,
  finalityConfirmations: 12,
  facilitatorTimeoutMs: 30_000,
  dispatchTimeoutMs: 90_000,
  leaseSeconds: 45,
  recoveryIntervalMs: 10_000,
  readinessIntervalMs: 300_000,
  dependencyCheckIntervalMs: 3_600_000,
  sanctionsListRefreshMs: 3_600_000,
  sanctionsListMaxAgeMs: 7 * 24 * 3_600_000,
  chainProjectionRefreshMs: 90_000,
  validAfterBackstopSeconds: 3_600,
  challengeTtlSeconds: 600,
  orderReadCapTtlSeconds: 1_800,
  reputationRetryDelaysSeconds: [5, 60, 3_000, 30_000] as const,
  // Customer limits sized for real volume (the owner's decision of
  // 2026-10-10); each one a customer can reach is tunable by its variable.
  abuse: {
    walletChallengesPerClientPerMinute: 300,
    walletChallengesGlobalPerMinute: 3_000,
    walletChallengesOutstandingGlobal: 10_000,
    signatureVerificationsGlobalPerMinute: 1_200,
    protectedReadsPerPayerPerMinute: 300,
    assetListsPerPayerPerMinute: 60,
    assetStateChangesPerPayerPerMinute: 100,
    federationGlobalConcurrency: 20,
    federationPerProviderConcurrency: 4,
    federationMaxProviders: 20,
    federationPerProviderPerMinute: 120,
    federationGlobalPerMinute: 300,
  },
} as const;

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = Number(env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function bounded(value: number, name: string, min: number, max: number): number {
  if (value < min || value > max) throw new Error(`${name} must be from ${min} to ${max}`);
  return value;
}

function positiveBigInt(env: NodeJS.ProcessEnv, name: string, fallback: bigint): bigint {
  const value = env[name]?.trim() ?? fallback.toString();
  if (!/^[1-9]\d*$/.test(value)) throw new Error(`${name} must be a positive integer`);
  return BigInt(value);
}

function hash(env: NodeJS.ProcessEnv, name: string): Hex {
  const value = required(env, name).toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(value) || /^0x0+$/.test(value)) {
    throw new Error(`${name} must be a non-zero bytes32 value`);
  }
  return value as Hex;
}

function httpsUrl(name: string, raw: string): string {
  const value = new URL(raw);
  if (value.protocol !== "https:" || value.username || value.password) {
    throw new Error(`${name} must be a credential-free HTTPS URL`);
  }
  return value.href.replace(/\/$/, "");
}

function databaseUrl(raw: string): string {
  const value = new URL(raw);
  if (!['postgres:', 'postgresql:'].includes(value.protocol) || !value.hostname ||
      !value.username || value.pathname === '/') {
    throw new Error("MIGRATION_DATABASE_URL must identify a PostgreSQL database and role");
  }
  return raw;
}

// Public JSON travels compressed and base64-encoded in a Railway variable,
// which holds at most 32,768 bytes. gzip's 32 KB window cannot match the
// definitions each signed catalog epoch repeats, so the release engine sends
// the manifest as brotli (large window) once gzip no longer fits. The engine
// does so only for a gateway whose release capabilities list "br-base64" in
// variableEncodings (scripts/release-capability-input.json).
const ENVELOPE_DECODERS = {
  "gzip-base64:": (bytes: Buffer, maxOutputLength: number) => gunzipSync(bytes, { maxOutputLength }),
  "br-base64:": (bytes: Buffer, maxOutputLength: number) => brotliDecompressSync(bytes, { maxOutputLength }),
} as const;
type EnvelopePrefix = keyof typeof ENVELOPE_DECODERS;

function decodeEnvelope(
  name: string,
  text: string,
  maxOutputLength: number,
  prefixes: readonly EnvelopePrefix[] = ["gzip-base64:"],
): string {
  try {
    const prefix = prefixes.find((value) => text.startsWith(value));
    if (!prefix) throw new Error();
    const encoded = text.slice(prefix.length);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error();
    return ENVELOPE_DECODERS[prefix](Buffer.from(encoded, "base64"), maxOutputLength).toString("utf8");
  } catch {
    throw new Error(`${name} is malformed`);
  }
}

function parseManifest(text: string): StandardRailManifest {
  try {
    const decoded = decodeEnvelope("STANDARD_RAIL_MANIFEST_JSON", text, 1_000_000, ["gzip-base64:", "br-base64:"]);
    assertNoDuplicateJsonKeys(decoded);
    return JSON.parse(decoded) as StandardRailManifest;
  } catch {
    throw new Error("STANDARD_RAIL_MANIFEST_JSON is malformed");
  }
}

function address(env: NodeJS.ProcessEnv, name: string): Address {
  const value = required(env, name);
  if (!/^0x[0-9a-fA-F]{40}$/.test(value) || /^0x0{40}$/i.test(value)) {
    throw new Error(`${name} must be a non-zero EVM address`);
  }
  return getAddress(value);
}

function parseSplitterCreationCode(env: NodeJS.ProcessEnv, expectedHash: Hex): Hex {
  const decoded = decodeEnvelope(
    "STANDARD_RAIL_SPLITTER_CREATION_CODE",
    required(env, "STANDARD_RAIL_SPLITTER_CREATION_CODE"),
    300_000,
  ).trim();
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(decoded) || decoded.length > 200_002) {
    throw new Error("STANDARD_RAIL_SPLITTER_CREATION_CODE must be EVM creation bytecode");
  }
  if (keccak256(decoded as Hex) !== expectedHash) {
    throw new Error("STANDARD_RAIL_SPLITTER_CREATION_CODE does not match its pinned hash");
  }
  return decoded as Hex;
}

function payerAccountTypes(raw: string | undefined): readonly PayerAccountType[] {
  const values = (raw ?? "eoa").split(",").map((value) => value.trim().toLowerCase()).filter(Boolean);
  if (values.length === 0) throw new Error("PAYER_ACCOUNT_TYPES must name at least one account type");
  for (const value of values) {
    if (!(PAYER_ACCOUNT_TYPES as readonly string[]).includes(value)) {
      throw new Error(`PAYER_ACCOUNT_TYPES accepts only ${PAYER_ACCOUNT_TYPES.join(" and ")}`);
    }
  }
  const unique = [...new Set(values)] as PayerAccountType[];
  if (!unique.includes("eoa")) throw new Error("PAYER_ACCOUNT_TYPES must include eoa");
  return unique;
}

function booleanFlag(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${name} must be either 'true' or 'false'`);
}

const MAX_SIGNERS_PER_KEY_ID = 8;

// A key ID maps to one address, or to several while artifacts signed by a
// rotated-out key are still carried beside those of its successor: every
// envelope hash covers its signature, so issued artifacts are never re-signed.
function parseTrustedSigners(
  raw: string | undefined,
  protocolAddress: Address,
): ReadonlyMap<string, readonly Address[]> {
  if (!raw?.trim()) return new Map([["gateway-protocol", [protocolAddress]]]);
  try {
    assertNoDuplicateJsonKeys(raw);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return new Map(Object.entries(parsed).map(([keyId, value]) => {
      const entries = typeof value === "string" ? [value] : value;
      if (
        !Array.isArray(entries) || entries.length === 0 || entries.length > MAX_SIGNERS_PER_KEY_ID ||
        entries.some((entry) => typeof entry !== "string" || /^0x0{40}$/i.test(entry))
      ) throw new Error("invalid signer list");
      const addresses = entries.map((entry: string) => getAddress(entry));
      if (new Set(addresses).size !== addresses.length) throw new Error("duplicate signer");
      return [keyId, addresses] as const;
    }));
  } catch {
    throw new Error("STANDARD_RAIL_TRUSTED_SIGNERS_JSON is malformed");
  }
}

export function loadStandardRailConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { signerFetch?: typeof fetch } = {},
): StandardRailConfig {
  const sandboxFacilitatorTransport=parseSandboxFacilitatorTransport(env);
  const manifest = parseManifest(required(env, "STANDARD_RAIL_MANIFEST_JSON"));
  const signers = loadGatewaySigners(env, options.signerFetch ? { fetch: options.signerFetch } : {});
  const encryptionHex = required(env, "STANDARD_RAIL_ENCRYPTION_KEY");
  if (!/^[0-9a-fA-F]{64}$/.test(encryptionHex)) {
    throw new Error("STANDARD_RAIL_ENCRYPTION_KEY must be 32 bytes of hex without 0x");
  }
  const encryptionKey = Buffer.from(encryptionHex, "hex");
  const cursorKey = createHash("sha256").update("daski:cursor:v1").update(encryptionKey).digest();
  const evidenceRpcUrls = [
    required(env, "BASE_RPC_URL"),
    ...(env.BASE_RPC_FALLBACK_URLS ?? "").split(",").map((value) => value.trim()).filter(Boolean),
  ].map((value, index) => httpsUrl(
    index === 0 ? "BASE_RPC_URL" : `BASE_RPC_FALLBACK_URLS[${index - 1}]`,
    value,
  ));
  const facilitatorBaseUrl = httpsUrl(
    "CDP_FACILITATOR_BASE_URL",
    env.CDP_FACILITATOR_BASE_URL ?? "https://api.cdp.coinbase.com/platform/v2/x402",
  );
  const splitterCreationCodeHash = hash(env, "STANDARD_RAIL_SPLITTER_CREATION_CODE_HASH");
  const commissionBps = integer(env, "STANDARD_RAIL_COMMISSION_BPS", 0);
  if (commissionBps >= 10_000) {
    throw new Error("STANDARD_RAIL_COMMISSION_BPS must be below 10000");
  }
  const baseChain = [8453, 84532].includes(Number(env.CHAIN_ID ?? 84532));
  const maxFee = positiveBigInt(env, "REPUTATION_MAX_FEE_PER_GAS_WEI", baseChain ? 3_000_000_000n : 100_000_000_000n);
  const priorityFee = positiveBigInt(env, "REPUTATION_MAX_PRIORITY_FEE_PER_GAS_WEI", 2_000_000_000n);
  const registerGas = positiveBigInt(env, "REPUTATION_REGISTER_GAS_LIMIT", 1_500_000n);
  const confirmationGas = positiveBigInt(env, "REPUTATION_CONFIRMATION_GAS_LIMIT", 750_000n);
  if (
    maxFee > 500_000_000_000n || priorityFee > 5_000_000_000n || priorityFee > maxFee
  ) throw new Error("Reputation relayer fee ceiling is invalid");
  const accountTypes = payerAccountTypes(env.PAYER_ACCOUNT_TYPES);
  // Mainnet gate: contract-account payers ship only with recorded conformance
  // evidence for the supported signers (spec §10, §B10).
  if (
    accountTypes.includes("contract") && Number(env.CHAIN_ID ?? 84532) === 8453 &&
    env.CONFORMANCE_EVIDENCE_RECORDED?.trim() !== "1"
  ) {
    throw new Error(
      "PAYER_ACCOUNT_TYPES including contract on Base mainnet requires CONFORMANCE_EVIDENCE_RECORDED=1",
    );
  }
  const sanctionsList = {
    url: httpsUrl(
      "STANDARD_RAIL_SANCTIONS_LIST_URL",
      env.STANDARD_RAIL_SANCTIONS_LIST_URL?.trim() || OFAC_SDN_XML_URL,
    ),
    refreshIntervalMs: bounded(
      integer(env, "STANDARD_RAIL_SANCTIONS_LIST_REFRESH_MS", DEFAULTS.sanctionsListRefreshMs),
      "STANDARD_RAIL_SANCTIONS_LIST_REFRESH_MS", 60_000, SANCTIONS_LIST_LIMITS.maxRefreshIntervalMs,
    ),
    maxAgeMs: bounded(
      integer(env, "STANDARD_RAIL_SANCTIONS_LIST_MAX_AGE_MS", DEFAULTS.sanctionsListMaxAgeMs),
      "STANDARD_RAIL_SANCTIONS_LIST_MAX_AGE_MS", SANCTIONS_LIST_LIMITS.minMaxAgeMs, SANCTIONS_LIST_LIMITS.maxMaxAgeMs,
    ),
  };
  if (sanctionsList.refreshIntervalMs >= sanctionsList.maxAgeMs) {
    throw new Error("STANDARD_RAIL_SANCTIONS_LIST_REFRESH_MS must be below STANDARD_RAIL_SANCTIONS_LIST_MAX_AGE_MS");
  }
  return {
    sandboxFacilitatorTransport,
    rpcReadMaxPerMinute: integer(env, "RPC_READ_MAX_PER_MINUTE", 300),
    commerceBaseline: parseCommerceBaseline(env.DASKI_COMMERCE_BASELINE_JSON),
    assetActionTargetEpochs: parseTargetEpochs(env.STANDARD_RAIL_ASSET_ACTION_TARGET_EPOCHS_JSON),
    localPrerequisites: new Set(Object.keys(env).filter(key => Boolean(env[key]?.trim()))),
    environment: env.STANDARD_RAIL_ENVIRONMENT?.trim() || "testnet",
    finalityTag: resolveFinalityTag(env.CHAIN_FINALITY_TAG, Number(env.CHAIN_ID ?? 84532)),
    migrationDatabaseUrl: databaseUrl(required(env, "MIGRATION_DATABASE_URL")),
    gatewayAudience: env.STANDARD_RAIL_GATEWAY_AUDIENCE?.trim() || required(env, "PUBLIC_URL"),
    facilitatorBaseUrl,
    facilitatorApiKeyId: required(env, "CDP_API_KEY_ID"),
    facilitatorApiKeySecret: required(env, "CDP_API_KEY_SECRET"),
    evidenceRpcUrls: evidenceRpcUrls as [string, ...string[]],
    encryptionKey,
    signers,
    trustedSigners: parseTrustedSigners(env.STANDARD_RAIL_TRUSTED_SIGNERS_JSON, signers.identity.address),
    manifest,
    splitterFactoryRuntimeCodeHash: hash(env, "STANDARD_RAIL_SPLITTER_FACTORY_RUNTIME_CODE_HASH"),
    splitterCreationCodeHash,
    dynamicListingPolicy: {
      splitterFactory: address(env, "STANDARD_RAIL_SPLITTER_FACTORY"),
      daskiCommissionReceiver: address(env, "STANDARD_RAIL_COMMISSION_RECEIVER"),
      commissionBps,
      splitterCreationCode: parseSplitterCreationCode(env, splitterCreationCodeHash),
    },
    screeningPolicy: {
      sanctionsOracle: address(env, "STANDARD_RAIL_SANCTIONS_ORACLE"),
      sanctionsOracleRuntimeCodeHash: hash(env, "STANDARD_RAIL_SANCTIONS_ORACLE_RUNTIME_CODE_HASH"),
    },
    sanctionsList,
    finalityConfirmations: integer(env, "STANDARD_RAIL_FINALITY_CONFIRMATIONS", DEFAULTS.finalityConfirmations),
    facilitatorTimeoutMs: integer(env, "STANDARD_RAIL_FACILITATOR_TIMEOUT_MS", DEFAULTS.facilitatorTimeoutMs),
    dispatchTimeoutMs: integer(env, "STANDARD_RAIL_DISPATCH_TIMEOUT_MS", DEFAULTS.dispatchTimeoutMs),
    leaseSeconds: integer(env, "STANDARD_RAIL_LEASE_SECONDS", DEFAULTS.leaseSeconds),
    recoveryIntervalMs: integer(env, "STANDARD_RAIL_RECOVERY_INTERVAL_MS", DEFAULTS.recoveryIntervalMs),
    readinessIntervalMs: integer(env, "STANDARD_RAIL_READINESS_INTERVAL_MS", DEFAULTS.readinessIntervalMs),
    // Capped at the longest timer delay Node keeps; a longer one fires every millisecond.
    dependencyCheckIntervalMs: Math.min(integer(
      env,
      "STANDARD_RAIL_DEPENDENCY_CHECK_INTERVAL_MS",
      DEFAULTS.dependencyCheckIntervalMs,
    ), 2_147_483_647),
    chainProjectionRefreshMs: integer(
      env,
      "CHAIN_PROJECTION_REFRESH_MS",
      DEFAULTS.chainProjectionRefreshMs,
    ),
    validAfterBackstopSeconds: integer(
      env,
      "DASKI_STANDARD_VALID_AFTER_BACKSTOP_SECONDS",
      DEFAULTS.validAfterBackstopSeconds,
    ),
    challengeTtlSeconds: integer(
      env,
      "DASKI_STANDARD_CHALLENGE_TTL_SECONDS",
      DEFAULTS.challengeTtlSeconds,
    ),
    orderReadCapTtlSeconds: integer(
      env,
      "DASKI_ORDER_READ_CAP_TTL_SECONDS",
      DEFAULTS.orderReadCapTtlSeconds,
    ),
    cursorKeyRing: { activeKeyId: "derived-v1", keys: new Map([["derived-v1", cursorKey]]) },
    reputationContract: getAddress(required(env, "REPUTATION_STORAGE_ADDRESS")),
    easAddress: getAddress(required(env, "EAS_ADDRESS")),
    reputationOutcomeSchemaUid: hash(env, "EAS_OUTCOME_SCHEMA_UID"),
    reputationConfirmationSchemaUid: hash(env, "EAS_CONFIRMATION_SCHEMA_UID"),
    reputationRetryDelaysSeconds: DEFAULTS.reputationRetryDelaysSeconds,
    reputationPermitTtlSeconds: integer(env, "REPUTATION_PERMIT_TTL_SECONDS", 900),
    reputationMaxFeePerGasWei: maxFee,
    reputationMaxPriorityFeePerGasWei: priorityFee,
    reputationRegisterGasLimit: registerGas,
    reputationConfirmationGasLimit: confirmationGas,
    confirmationCircleExecutionQualified: booleanFlag(env, "CONFIRMATION_CIRCLE_EXECUTION_QUALIFIED", false),
    confirmationDeadlineSeconds: 300,
    confirmationMaxPerOrder: 3,
    confirmationMaxPerPayerPerDay: 20,
    confirmationMaxGlobalPerDay: 500,
    payerAccountTypes: accountTypes,
    payerSignatureVerifyTimeoutMs: integer(
      env,
      "PAYER_SIGNATURE_VERIFY_TIMEOUT_MS",
      DEFAULTS.payerSignatureVerifyTimeoutMs,
    ),
    ownerSwaps: {
      enabled: booleanFlag(env, "OWNER_SWAPS_ENABLED", false),
      perProviderPerDay: integer(
        env,
        "OWNER_SWAPS_PER_PROVIDER_PER_DAY",
        DEFAULTS.ownerSwapsPerProviderPerDay,
      ),
    },
    abuse: {
      ...DEFAULTS.abuse,
      walletChallengesPerClientPerMinute: integer(
        env,
        "WALLET_CHALLENGES_PER_CLIENT_PER_MINUTE",
        DEFAULTS.abuse.walletChallengesPerClientPerMinute,
      ),
      walletChallengesGlobalPerMinute: integer(
        env,
        "WALLET_CHALLENGES_GLOBAL_PER_MINUTE",
        DEFAULTS.abuse.walletChallengesGlobalPerMinute,
      ),
      signatureVerificationsGlobalPerMinute: integer(
        env,
        "PAYER_SIGNATURE_VERIFICATIONS_GLOBAL_PER_MINUTE",
        DEFAULTS.abuse.signatureVerificationsGlobalPerMinute,
      ),
      protectedReadsPerPayerPerMinute: integer(
        env,
        "PROTECTED_READS_PER_PAYER_PER_MINUTE",
        DEFAULTS.abuse.protectedReadsPerPayerPerMinute,
      ),
      assetListsPerPayerPerMinute: integer(
        env,
        "ASSET_LISTS_PER_PAYER_PER_MINUTE",
        DEFAULTS.abuse.assetListsPerPayerPerMinute,
      ),
      assetStateChangesPerPayerPerMinute: integer(
        env,
        "ASSET_STATE_CHANGES_PER_PAYER_PER_MINUTE",
        DEFAULTS.abuse.assetStateChangesPerPayerPerMinute,
      ),
    },
  };
}
