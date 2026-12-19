import { describe, expect, it } from "vitest";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { getAddress, keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadStandardRailConfig } from "../src/standardRail/config.js";

const protocolKey = `0x${"11".repeat(32)}`;
const creationCode = `0x${"6001600101".repeat(4)}` as const;
const creationCodeHash = keccak256(creationCode);

function standardEnv(): NodeJS.ProcessEnv {
  const manifest = JSON.stringify({
    providerControlProfiles: [],
  });
  return {
    MIGRATION_DATABASE_URL: "postgresql://migrator:secret@db.example.test/daski",
    PUBLIC_URL: "https://gateway.example.test",
    CDP_API_KEY_ID: "cdp-key-id",
    CDP_API_KEY_SECRET: "cdp-key-secret",
    FACILITATOR_PRIVATE_KEY: protocolKey,
    STANDARD_RAIL_ENCRYPTION_KEY: "33".repeat(32),
    BASE_RPC_URL: "https://primary-rpc.example.test",
    BASE_RPC_FALLBACK_URLS: "https://fallback-rpc.example.test",
    STANDARD_RAIL_MANIFEST_JSON: `gzip-base64:${gzipSync(manifest).toString("base64")}`,
    STANDARD_RAIL_SPLITTER_FACTORY_RUNTIME_CODE_HASH: `0x${"66".repeat(32)}`,
    STANDARD_RAIL_SPLITTER_CREATION_CODE_HASH: creationCodeHash,
    STANDARD_RAIL_SPLITTER_CREATION_CODE:
      `gzip-base64:${gzipSync(creationCode).toString("base64")}`,
    STANDARD_RAIL_SPLITTER_FACTORY: "0x9999999999999999999999999999999999999999",
    STANDARD_RAIL_COMMISSION_RECEIVER: "0x8888888888888888888888888888888888888888",
    STANDARD_RAIL_COMMISSION_BPS: "250",
    STANDARD_RAIL_SANCTIONS_ORACLE: "0x7777777777777777777777777777777777777777",
    STANDARD_RAIL_SANCTIONS_ORACLE_RUNTIME_CODE_HASH: `0x${"99".repeat(32)}`,
    REPUTATION_STORAGE_ADDRESS: "0x1111111111111111111111111111111111111111",
    EAS_ADDRESS: "0x2222222222222222222222222222222222222222",
    EAS_OUTCOME_SCHEMA_UID: `0x${"44".repeat(32)}`,
    EAS_CONFIRMATION_SCHEMA_UID: `0x${"55".repeat(32)}`,
  };
}

describe("standard rail environment contract", () => {
  it("reuses the existing gateway signer, RPC, and EAS variables", () => {
    const config = loadStandardRailConfig(standardEnv());

    const protocolAddress = privateKeyToAccount(protocolKey as `0x${string}`).address;
    expect(config.signers.backend).toBe("local");
    expect(config.signers.identity.address).toBe(protocolAddress);
    expect(config.signers.sender.address).toBe(protocolAddress);
    expect(config.signers.prerequisites).toEqual(["FACILITATOR_PRIVATE_KEY"]);
    expect(config.evidenceRpcUrls).toEqual([
      "https://primary-rpc.example.test",
      "https://fallback-rpc.example.test",
    ]);
    expect(config.reputationOutcomeSchemaUid).toBe(`0x${"44".repeat(32)}`);
    expect(config.reputationConfirmationSchemaUid).toBe(`0x${"55".repeat(32)}`);
    expect(config.reputationConfirmationGasLimit).toBe(750_000n);
    expect(config.splitterFactoryRuntimeCodeHash).toBe(`0x${"66".repeat(32)}`);
    expect(config.splitterCreationCodeHash).toBe(creationCodeHash);
  });

  it("checks dependencies hourly by default, apart from the five-minute readiness work", () => {
    const config = loadStandardRailConfig(standardEnv());
    expect(config.readinessIntervalMs).toBe(300_000);
    expect(config.dependencyCheckIntervalMs).toBe(3_600_000);
    const tuned = loadStandardRailConfig({ ...standardEnv(), STANDARD_RAIL_DEPENDENCY_CHECK_INTERVAL_MS: "600000" });
    expect(tuned.dependencyCheckIntervalMs).toBe(600_000);
    expect(tuned.readinessIntervalMs).toBe(300_000);
    expect(() => loadStandardRailConfig({ ...standardEnv(), STANDARD_RAIL_DEPENDENCY_CHECK_INTERVAL_MS: "0" }))
      .toThrow("STANDARD_RAIL_DEPENDENCY_CHECK_INTERVAL_MS must be a positive integer");
    // Node runs a longer timer delay every millisecond, so it is capped.
    expect(loadStandardRailConfig({ ...standardEnv(), STANDARD_RAIL_DEPENDENCY_CHECK_INTERVAL_MS: "99999999999" })
      .dependencyCheckIntervalMs).toBe(2_147_483_647);
  });

  it("reads the OFAC list settings within their bounds, refresh below maximum age", () => {
    expect(loadStandardRailConfig(standardEnv()).sanctionsList).toEqual({
      url: "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML",
      refreshIntervalMs: 3_600_000,
      maxAgeMs: 604_800_000,
    });
    expect(() => loadStandardRailConfig({ ...standardEnv(), STANDARD_RAIL_SANCTIONS_LIST_URL: "http://sanctions.example/SDN.XML" }))
      .toThrow("STANDARD_RAIL_SANCTIONS_LIST_URL must be a credential-free HTTPS URL");
    expect(() => loadStandardRailConfig({ ...standardEnv(), STANDARD_RAIL_SANCTIONS_LIST_REFRESH_MS: String(25 * 3_600_000) }))
      .toThrow("STANDARD_RAIL_SANCTIONS_LIST_REFRESH_MS must be from 60000 to 86400000");
    expect(() => loadStandardRailConfig({ ...standardEnv(), STANDARD_RAIL_SANCTIONS_LIST_MAX_AGE_MS: String(15 * 24 * 3_600_000) }))
      .toThrow("STANDARD_RAIL_SANCTIONS_LIST_MAX_AGE_MS must be from 3600000 to 1209600000");
    expect(() => loadStandardRailConfig({
      ...standardEnv(), STANDARD_RAIL_SANCTIONS_LIST_REFRESH_MS: "7200000", STANDARD_RAIL_SANCTIONS_LIST_MAX_AGE_MS: "7200000",
    })).toThrow("STANDARD_RAIL_SANCTIONS_LIST_REFRESH_MS must be below STANDARD_RAIL_SANCTIONS_LIST_MAX_AGE_MS");
  });

  it("loads the first-class dynamic listing deployment policy", () => {
    const config = loadStandardRailConfig(standardEnv());

    expect(config.dynamicListingPolicy).toEqual({
      splitterFactory: "0x9999999999999999999999999999999999999999",
      daskiCommissionReceiver: "0x8888888888888888888888888888888888888888",
      commissionBps: 250,
      splitterCreationCode: creationCode,
    });
    expect(config.screeningPolicy).toEqual({
      sanctionsOracle: "0x7777777777777777777777777777777777777777",
      sanctionsOracleRuntimeCodeHash: `0x${"99".repeat(32)}`,
    });
  });

  it("rejects an uncompressed manifest value", () => {
    const env = standardEnv();
    env.STANDARD_RAIL_MANIFEST_JSON = JSON.stringify({ providerControlProfiles: [] });
    expect(() => loadStandardRailConfig(env)).toThrow(/MANIFEST_JSON is malformed/);
  });

  it("accepts a brotli manifest value with the same content as gzip", () => {
    const manifest = JSON.stringify({ providerControlProfiles: [], actionCatalogs: [{ marker: "x".repeat(5_000) }] });
    const gzip = standardEnv();
    gzip.STANDARD_RAIL_MANIFEST_JSON = `gzip-base64:${gzipSync(manifest).toString("base64")}`;
    const brotli = standardEnv();
    brotli.STANDARD_RAIL_MANIFEST_JSON = `br-base64:${brotliCompressSync(manifest).toString("base64")}`;
    expect(loadStandardRailConfig(brotli).manifest).toEqual(loadStandardRailConfig(gzip).manifest);
  });

  it("bounds a brotli manifest to the same decoded size as gzip", () => {
    const env = standardEnv();
    const oversized = JSON.stringify({ providerControlProfiles: [], padding: "x".repeat(1_000_001) });
    env.STANDARD_RAIL_MANIFEST_JSON = `br-base64:${brotliCompressSync(oversized).toString("base64")}`;
    expect(() => loadStandardRailConfig(env)).toThrow(/MANIFEST_JSON is malformed/);
  });

  it.each([
    ["an unknown prefix", "zstd-base64:AAAA"],
    ["non-base64 brotli", "br-base64:not base64!"],
    ["brotli bytes that do not decode", `br-base64:${Buffer.from("not brotli").toString("base64")}`],
  ])("rejects a manifest value with %s", (_label, value) => {
    const env = standardEnv();
    env.STANDARD_RAIL_MANIFEST_JSON = value;
    expect(() => loadStandardRailConfig(env)).toThrow(/MANIFEST_JSON is malformed/);
  });

  it("keeps splitter creation code gzip-only", () => {
    const env = standardEnv();
    env.STANDARD_RAIL_SPLITTER_CREATION_CODE =
      `br-base64:${brotliCompressSync(creationCode).toString("base64")}`;
    expect(() => loadStandardRailConfig(env)).toThrow(/SPLITTER_CREATION_CODE is malformed/);
  });

  it("rejects splitter creation code that does not match its pinned hash", () => {
    const env = standardEnv();
    env.STANDARD_RAIL_SPLITTER_CREATION_CODE =
      `gzip-base64:${gzipSync("0x60016002" as string).toString("base64")}`;
    expect(() => loadStandardRailConfig(env))
      .toThrow(/does not match its pinned hash/);
  });

  it("rejects a commission that cannot fund both payment legs", () => {
    const env = standardEnv();
    env.STANDARD_RAIL_COMMISSION_BPS = "10000";
    expect(() => loadStandardRailConfig(env)).toThrow(/below 10000/);
  });

  it.each([
    "STANDARD_RAIL_SPLITTER_FACTORY_RUNTIME_CODE_HASH",
    "STANDARD_RAIL_SPLITTER_CREATION_CODE_HASH",
    "STANDARD_RAIL_SANCTIONS_ORACLE_RUNTIME_CODE_HASH",
  ])("rejects a missing %s trust anchor", (name) => {
    const env = standardEnv();
    delete env[name];
    expect(() => loadStandardRailConfig(env)).toThrow(`${name} is required`);
  });

  it.each([
    "STANDARD_RAIL_SPLITTER_FACTORY_RUNTIME_CODE_HASH",
    "STANDARD_RAIL_SPLITTER_CREATION_CODE_HASH",
    "STANDARD_RAIL_SANCTIONS_ORACLE_RUNTIME_CODE_HASH",
  ])("rejects a malformed %s trust anchor", (name) => {
    const env = standardEnv();
    env[name] = "0x1234";
    expect(() => loadStandardRailConfig(env)).toThrow(/non-zero bytes32/);
  });

  it.each([
    "STANDARD_RAIL_SPLITTER_FACTORY_RUNTIME_CODE_HASH",
    "STANDARD_RAIL_SPLITTER_CREATION_CODE_HASH",
    "STANDARD_RAIL_SANCTIONS_ORACLE_RUNTIME_CODE_HASH",
  ])("rejects an all-zero %s trust anchor", (name) => {
    const env = standardEnv();
    env[name] = `0x${"00".repeat(32)}`;
    expect(() => loadStandardRailConfig(env)).toThrow(/non-zero bytes32/);
  });

  it.each([
    "STANDARD_RAIL_SPLITTER_FACTORY",
    "STANDARD_RAIL_COMMISSION_RECEIVER",
    "STANDARD_RAIL_SANCTIONS_ORACLE",
  ])("rejects an all-zero %s address", (name) => {
    const env = standardEnv();
    env[name] = `0x${"00".repeat(20)}`;
    expect(() => loadStandardRailConfig(env)).toThrow(/non-zero EVM address/);
  });
});

describe("payer account types and owner swaps", () => {
  it("defaults to plain wallets, no owner swaps, and the five-second verification deadline", () => {
    const config = loadStandardRailConfig(standardEnv());
    expect(config.payerAccountTypes).toEqual(["eoa"]);
    expect(config.payerSignatureVerifyTimeoutMs).toBe(5_000);
    expect(config.ownerSwaps).toEqual({ enabled: false, perProviderPerDay: 50 });
  });

  it("reads the safe tag on testnet, finalized on Base mainnet, and honors CHAIN_FINALITY_TAG", () => {
    expect(loadStandardRailConfig(standardEnv()).finalityTag).toBe("safe");
    expect(loadStandardRailConfig({ ...standardEnv(), CHAIN_ID: "8453" }).finalityTag).toBe("finalized");
    expect(loadStandardRailConfig({ ...standardEnv(), CHAIN_FINALITY_TAG: "finalized" }).finalityTag).toBe("finalized");
    expect(loadStandardRailConfig({ ...standardEnv(), CHAIN_ID: "8453", CHAIN_FINALITY_TAG: "safe" }).finalityTag).toBe("safe");
    for (const raw of ["", "pending", "earliest", "LATEST", " safe"]) {
      expect(() => loadStandardRailConfig({ ...standardEnv(), CHAIN_FINALITY_TAG: raw }))
        .toThrow(/CHAIN_FINALITY_TAG must be/);
    }
  });

  it("accepts CHAIN_FINALITY_TAG=latest off Base mainnet and refuses it on Base mainnet", () => {
    expect(loadStandardRailConfig({ ...standardEnv(), CHAIN_FINALITY_TAG: "latest" }).finalityTag).toBe("latest");
    expect(loadStandardRailConfig({ ...standardEnv(), CHAIN_ID: "84532", CHAIN_FINALITY_TAG: "latest" }).finalityTag)
      .toBe("latest");
    expect(() => loadStandardRailConfig({ ...standardEnv(), CHAIN_ID: "8453", CHAIN_FINALITY_TAG: "latest" }))
      .toThrow("CHAIN_FINALITY_TAG=latest is refused on Base mainnet");
  });

  it("admits deployed contract accounts on testnet when configured", () => {
    const config = loadStandardRailConfig({
      ...standardEnv(),
      PAYER_ACCOUNT_TYPES: "eoa,contract",
      PAYER_SIGNATURE_VERIFY_TIMEOUT_MS: "2500",
      OWNER_SWAPS_ENABLED: "true",
      OWNER_SWAPS_PER_PROVIDER_PER_DAY: "5",
    });
    expect(config.payerAccountTypes).toEqual(["eoa", "contract"]);
    expect(config.payerSignatureVerifyTimeoutMs).toBe(2_500);
    expect(config.ownerSwaps).toEqual({ enabled: true, perProviderPerDay: 5 });
  });

  it("refuses unknown account types, a set without eoa, and malformed flags", () => {
    expect(() => loadStandardRailConfig({ ...standardEnv(), PAYER_ACCOUNT_TYPES: "eoa,safe" }))
      .toThrow(/PAYER_ACCOUNT_TYPES accepts only/);
    expect(() => loadStandardRailConfig({ ...standardEnv(), PAYER_ACCOUNT_TYPES: "contract" }))
      .toThrow(/must include eoa/);
    expect(() => loadStandardRailConfig({ ...standardEnv(), OWNER_SWAPS_ENABLED: "yes" }))
      .toThrow(/OWNER_SWAPS_ENABLED/);
  });

  it("gates contract accounts on Base mainnet behind recorded conformance evidence", () => {
    const mainnet = { ...standardEnv(), CHAIN_ID: "8453", PAYER_ACCOUNT_TYPES: "eoa,contract" };
    expect(() => loadStandardRailConfig(mainnet)).toThrow(/CONFORMANCE_EVIDENCE_RECORDED=1/);
    expect(loadStandardRailConfig({ ...mainnet, CONFORMANCE_EVIDENCE_RECORDED: "1" }).payerAccountTypes)
      .toEqual(["eoa", "contract"]);
    expect(loadStandardRailConfig({ ...standardEnv(), CHAIN_ID: "8453" }).payerAccountTypes).toEqual(["eoa"]);
  });
});

describe("builder code", () => {
  it("is off by default and when empty, appended when set, and refuses to boot on any other value", () => {
    expect(loadStandardRailConfig(standardEnv()).signers.attribution.current()).toBeNull();
    expect(loadStandardRailConfig({ ...standardEnv(), BASE_BUILDER_CODE: "" }).signers.attribution.current()).toBeNull();
    const config = loadStandardRailConfig({ ...standardEnv(), BASE_BUILDER_CODE: "bc_0h3q8lqm" });
    expect(config.signers.attribution.code).toBe("bc_0h3q8lqm");
    expect(config.signers.sender.attribution).toBe(config.signers.attribution);
    expect(config.signers.attribution.current()).toBe("0x62635f30683371386c716d0b0080218021802180218021802180218021");
    for (const value of ["BC_0H3Q8LQM", "bc-0h3q8lqm", "x".repeat(33)]) {
      expect(() => loadStandardRailConfig({ ...standardEnv(), BASE_BUILDER_CODE: value }))
        .toThrow("BASE_BUILDER_CODE must be 1 to 32 characters of a-z, 0-9 and _");
    }
  });
});

describe("public projection refresh cadence", () => {
  it("defaults to 90 seconds and accepts a positive override", () => {
    expect(loadStandardRailConfig(standardEnv()).chainProjectionRefreshMs).toBe(90_000);
    expect(
      loadStandardRailConfig({ ...standardEnv(), CHAIN_PROJECTION_REFRESH_MS: "15000" })
        .chainProjectionRefreshMs,
    ).toBe(15_000);
    expect(() => loadStandardRailConfig({ ...standardEnv(), CHAIN_PROJECTION_REFRESH_MS: "0" }))
      .toThrow(/CHAIN_PROJECTION_REFRESH_MS/);
  });
});


describe("reputation fee reserve defaults", () => {
  it.each([8453, 84532])("uses a 3 gwei ceiling on Base chain %s", (chainId) => {
    const config = loadStandardRailConfig({ ...standardEnv(), CHAIN_ID: String(chainId) });
    expect(config.reputationMaxFeePerGasWei).toBe(3_000_000_000n);
    expect(config.reputationRegisterGasLimit * config.reputationMaxFeePerGasWei).toBe(4_500_000_000_000_000n);
  });
  it("retains the non-Base ceiling and explicit overrides", () => {
    expect(loadStandardRailConfig({ ...standardEnv(), CHAIN_ID: "1" }).reputationMaxFeePerGasWei).toBe(100_000_000_000n);
    expect(loadStandardRailConfig({ ...standardEnv(), CHAIN_ID: "8453", REPUTATION_MAX_FEE_PER_GAS_WEI: "7000000000" }).reputationMaxFeePerGasWei).toBe(7_000_000_000n);
  });
});

it("keeps Circle execution qualification explicit and independent of wallet conformance",()=>{
  expect(loadStandardRailConfig(standardEnv()).confirmationCircleExecutionQualified).toBe(false);
  expect(loadStandardRailConfig({...standardEnv(),CONFORMANCE_EVIDENCE_RECORDED:"1"}).confirmationCircleExecutionQualified).toBe(false);
  expect(loadStandardRailConfig({...standardEnv(),CONFIRMATION_CIRCLE_EXECUTION_QUALIFIED:"false"}).confirmationCircleExecutionQualified).toBe(false);
  expect(loadStandardRailConfig({...standardEnv(),CONFIRMATION_CIRCLE_EXECUTION_QUALIFIED:"true"}).confirmationCircleExecutionQualified).toBe(true);
  expect(()=>loadStandardRailConfig({...standardEnv(),CONFIRMATION_CIRCLE_EXECUTION_QUALIFIED:"yes"})).toThrow(/CONFIRMATION_CIRCLE_EXECUTION_QUALIFIED/);
});

describe("customer rate limits", () => {
  it("default to volume-sized limits and accept a positive override for each", () => {
    const abuse = loadStandardRailConfig(standardEnv()).abuse;
    expect(abuse).toMatchObject({
      walletChallengesPerClientPerMinute: 300, walletChallengesGlobalPerMinute: 3000,
      signatureVerificationsGlobalPerMinute: 1200, protectedReadsPerPayerPerMinute: 300,
      assetListsPerPayerPerMinute: 60, assetStateChangesPerPayerPerMinute: 100,
    });
    const overridden = loadStandardRailConfig({
      ...standardEnv(), WALLET_CHALLENGES_PER_CLIENT_PER_MINUTE: "500", WALLET_CHALLENGES_GLOBAL_PER_MINUTE: "5000",
      PROTECTED_READS_PER_PAYER_PER_MINUTE: "600", ASSET_LISTS_PER_PAYER_PER_MINUTE: "120",
      ASSET_STATE_CHANGES_PER_PAYER_PER_MINUTE: "200", PAYER_SIGNATURE_VERIFICATIONS_GLOBAL_PER_MINUTE: "2400",
    }).abuse;
    expect(overridden).toMatchObject({
      walletChallengesPerClientPerMinute: 500, walletChallengesGlobalPerMinute: 5000,
      protectedReadsPerPayerPerMinute: 600, assetListsPerPayerPerMinute: 120,
      assetStateChangesPerPayerPerMinute: 200, signatureVerificationsGlobalPerMinute: 2400,
    });
    for (const name of ["WALLET_CHALLENGES_PER_CLIENT_PER_MINUTE", "PROTECTED_READS_PER_PAYER_PER_MINUTE"]) {
      expect(() => loadStandardRailConfig({ ...standardEnv(), [name]: "0" })).toThrow(new RegExp(name));
    }
  });
});

describe("trusted manifest signers", () => {
  const first = "0x1111111111111111111111111111111111111111";
  const second = "0x2222222222222222222222222222222222222222";

  it("defaults to the protocol key's own address under gateway-protocol", () => {
    const config = loadStandardRailConfig(standardEnv());
    expect([...config.trustedSigners]).toEqual([
      ["gateway-protocol", [privateKeyToAccount(protocolKey as `0x${string}`).address]],
    ]);
  });

  it("accepts one address or several per key ID", () => {
    const config = loadStandardRailConfig({
      ...standardEnv(),
      STANDARD_RAIL_TRUSTED_SIGNERS_JSON: JSON.stringify({ "gateway-protocol": [first, second], legacy: first }),
    });
    expect(config.trustedSigners.get("gateway-protocol")).toEqual([getAddress(first), getAddress(second)]);
    expect(config.trustedSigners.get("legacy")).toEqual([getAddress(first)]);
  });

  it.each([
    ["an empty list", { "gateway-protocol": [] }],
    ["a zero address", { "gateway-protocol": [`0x${"00".repeat(20)}`] }],
    ["a repeated address", { "gateway-protocol": [first, first.toUpperCase().replace("0X", "0x")] }],
    ["a non-address entry", { "gateway-protocol": [first, 7] }],
    ["more than eight addresses", { "gateway-protocol": Array.from({ length: 9 }, (_, index) =>
      `0x${(index + 1).toString(16).padStart(40, "0")}`) }],
    ["a list instead of a map", [first]],
  ])("rejects %s", (_label, value) => {
    expect(() => loadStandardRailConfig({
      ...standardEnv(),
      STANDARD_RAIL_TRUSTED_SIGNERS_JSON: JSON.stringify(value),
    })).toThrow(/STANDARD_RAIL_TRUSTED_SIGNERS_JSON is malformed/);
  });
});
