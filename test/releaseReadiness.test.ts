import { describe, expect, it, vi } from "vitest";
import { parseCommerceBaseline, parseTargetEpochs } from "../src/standardRail/releaseBaseline.js";
import { parseReleaseCapabilityManifest } from "../src/standardRail/releaseCapabilities.js";
import { canonicalHash } from "../src/standardRail/canonical.js";
import { StandardRailService } from "../src/standardRail/service.js";

describe("local commerce readiness", () => {
  const hash = "0x" + "1".repeat(64);
  const baseline = { schemaVersion: 1, role: "gateway", network: "eip155:84532",
    observedAt: "2020-01-01T00:00:00Z", sources: [{ deploymentId: "old", digest: "sha256:" + "a".repeat(64) }],
    offered: [{ serviceId: hash, serviceSlug: "service", skillId: "skill", skillContractHash: hash,
      listingManifestHash: hash, localPrerequisites: ["REQUIRED_KEY"] }] };
  const build = () => {
    const service = Object.create(StandardRailService.prototype);
    Object.assign(service, { locallyReady: true, pool: { query: vi.fn(async () => ({ rows: [] })) },
      assetFederation: { activateAdmissions: vi.fn(async () => undefined) },
      railConfig: { commerceBaseline: parseCommerceBaseline(JSON.stringify(baseline)), localPrerequisites: new Set(["REQUIRED_KEY"]) },
      appConfig: { x402Network: "eip155:84532" },
      catalog: { validateCommerce: vi.fn(async () => baseline.offered.map(item => ({ ...item, compiled: true }))) },
      refreshDependencyReadiness: vi.fn(() => { throw new Error("external probe must not gate readiness"); }) });
    return service;
  };
  it("accepts an old baseline observation using only actual local compilation", async () => {
    const service = build();
    expect(await service.commerceReadiness()).toBe(true);
    expect(service.assetFederation.activateAdmissions).toHaveBeenCalledWith({ readOnly: true });
    expect(service.catalog.validateCommerce).toHaveBeenCalledWith([hash]);
    expect(service.refreshDependencyReadiness).not.toHaveBeenCalled();
  });
  it("fails candidate readiness on missing local prerequisites, schemas, or baseline contracts", async () => {
    const service = build();
    service.railConfig.localPrerequisites.clear();
    expect(await service.commerceReadiness()).toBe(false);
    delete service.commerceReadinessMemo;
    service.railConfig.localPrerequisites.add("REQUIRED_KEY");
    service.catalog.validateCommerce.mockResolvedValue([]);
    expect(await service.commerceReadiness()).toBe(false);
    delete service.commerceReadinessMemo;
    service.catalog.validateCommerce.mockRejectedValue(new Error("unsupported schema"));
    expect(await service.commerceReadiness()).toBe(false);
  });
  it("shares one bounded local readiness check across a concurrent public probe flood", async () => {
    const service = build();
    expect(await Promise.all(Array.from({ length: 400 }, () => service.commerceReadiness()))).toEqual(Array(400).fill(true));
    expect(service.pool.query).toHaveBeenCalledTimes(1);
    expect(service.catalog.validateCommerce).toHaveBeenCalledTimes(1);
    service.commerceReadinessMemo.expiresAt = 0;
    expect(await service.commerceReadiness()).toBe(true);
    expect(service.pool.query).toHaveBeenCalledTimes(2);
  });
  // A service whose catalog has a memo version, as the real catalog does,
  // and whose checks wait until the test releases them.
  const versioned = () => {
    const service = build();
    const state = { version: 0, admissions: 0, pending: [] as Array<() => void> };
    const offered = baseline.offered.map(item => ({ ...item, compiled: true }));
    service.catalog = {
      memoVersion: () => `${state.version}:0`,
      validateCommerce: vi.fn(() => new Promise(resolve => state.pending.push(() => resolve(offered)))),
    };
    Object.defineProperty(service.assetFederation, "admissionVersion", { get: () => state.admissions });
    const release = async () => {
      while (state.pending.length === 0) await new Promise(resolve => setImmediate(resolve));
      state.pending.splice(0).forEach(resolve => resolve());
    };
    return { service, state, release };
  };
  it("shares one local commerce check between concurrent readiness and capabilities reads", async () => {
    const { service, release } = versioned();
    const asked = vi.spyOn(service, "validateLocalCommerce");
    const check = service.validateLocalCommerce();
    expect(service.validateLocalCommerce()).toBe(check);
    // /health/live, asked while a capabilities check runs, waits for that check.
    const health = service.commerceReadiness();
    await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(3));
    expect(asked.mock.results[2]!.value).toBe(check);
    await release();
    expect(await health).toBe(true);
    expect(await check).toHaveLength(1);
    expect(service.catalog.validateCommerce).toHaveBeenCalledTimes(1);
  });
  it("answers concurrent capabilities reads from one local commerce check", async () => {
    const { service, release } = versioned();
    Object.assign(service.railConfig, { signers: { prerequisites: [] },
      manifest: { servicingAdmissions: [], actionCatalogs: [], providerControlProfiles: [] } });
    service.releaseRetirements = { inventory: async () => [], retainedAdmissions: async () => [] };
    // The release engine sends three samples to each role at once.
    const reads = Promise.all([1, 2, 3].map(() => service.releaseCapabilities()));
    await release();
    const answers = await reads;
    expect(service.catalog.validateCommerce).toHaveBeenCalledTimes(1);
    for (const answer of answers) {
      expect(answer.executableListings).toEqual([expect.objectContaining({
        listingManifestHash: hash, localPrerequisites: expect.arrayContaining(["BASE_RPC_URL"]) })]);
    }
  });
  it("reuses a finished check until a write on this replica or the memo window ends", async () => {
    const { service, state, release } = versioned();
    const first = service.validateLocalCommerce();
    await release();
    await first;
    expect(service.validateLocalCommerce()).toBe(first);
    state.version += 1;
    const second = service.validateLocalCommerce();
    expect(second).not.toBe(first);
    await release();
    await second;
    state.admissions += 1;
    const third = service.validateLocalCommerce();
    expect(third).not.toBe(second);
    await release();
    await third;
    service.localCommerceMemo.expiresAt = Date.now();
    const fourth = service.validateLocalCommerce();
    await release();
    await fourth;
    expect(service.catalog.validateCommerce).toHaveBeenCalledTimes(4);
  });
  it("runs one check at a time: a newer one waits, and callers meanwhile share it", async () => {
    const { service, state, release } = versioned();
    const first = service.validateLocalCommerce();
    state.version += 1;
    const second = service.validateLocalCommerce();
    state.version += 1;
    expect(service.validateLocalCommerce()).toBe(second);
    expect(second).not.toBe(first);
    // The newer check has not started: only the running one reads.
    expect(service.catalog.validateCommerce).toHaveBeenCalledTimes(1);
    await release();
    await first;
    await release();
    await second;
    expect(service.catalog.validateCommerce).toHaveBeenCalledTimes(2);
    // It read the version current when it started, so it is reused.
    expect(service.validateLocalCommerce()).toBe(second);
  });
  it("keeps the next check when the running one fails", async () => {
    const { service, state, release } = versioned();
    service.catalog.validateCommerce.mockImplementationOnce(() => new Promise((_, reject) =>
      state.pending.push(() => reject(new Error("unsupported schema")))));
    const first = service.validateLocalCommerce();
    state.version += 1;
    const second = service.validateLocalCommerce();
    await release();
    await expect(first).rejects.toThrow("unsupported schema");
    expect(service.validateLocalCommerce()).toBe(second);
    await release();
    expect(await second).toHaveLength(1);
  });
  it("reads a check again when Postgres could not complete it", async () => {
    const { service, release } = versioned();
    service.catalog.validateCommerce.mockRejectedValueOnce(Object.assign(new Error("deadlock detected"), { code: "40P01" }));
    const check = service.validateLocalCommerce();
    await release();
    expect(await check).toHaveLength(1);
    expect(service.catalog.validateCommerce).toHaveBeenCalledTimes(2);
  });
  it("never reuses a failed local commerce check", async () => {
    const { service, release } = versioned();
    service.catalog.validateCommerce.mockRejectedValueOnce(new Error("database restarting"));
    await expect(service.validateLocalCommerce()).rejects.toThrow("database restarting");
    const retried = service.validateLocalCommerce();
    await release();
    expect(await retried).toHaveLength(1);
    expect(service.catalog.validateCommerce).toHaveBeenCalledTimes(2);
  });
  it("shares a check without a memo version only while it runs", async () => {
    const service = build();
    const first = service.validateLocalCommerce();
    expect(service.validateLocalCommerce()).toBe(first);
    await first;
    await service.validateLocalCommerce();
    expect(service.catalog.validateCommerce).toHaveBeenCalledTimes(2);
  });
  it("hashes the startup manifest once and answers each read from those hashes", () => {
    const service = build();
    const actions = [{ actionId: "a", serviceId: hash, actionDefinitionHash: hash }];
    const catalog = { payload: { actions } };
    const admission = (actionCatalogHash: string) => ({ payload: { providerAgentId: "7", actionCatalogEpoch: 1, actionCatalogHash } });
    const known = admission(canonicalHash(catalog));
    const unknown = admission("0x" + "2".repeat(64));
    const profile = { payload: { providerAgentId: "7", servicingProfileEpoch: 1 } };
    service.railConfig.manifest = { servicingAdmissions: [known, unknown], actionCatalogs: [catalog],
      providerControlProfiles: [profile] };
    const hashes = service.manifestHashes();
    expect(service.manifestHashes()).toBe(hashes);
    expect(hashes.servicingAdmissions).toEqual([canonicalHash(known), canonicalHash(unknown)]);
    expect(hashes.providerControlProfiles).toEqual([canonicalHash(profile)]);
    expect(hashes.actionCatalogs.get(known.payload.actionCatalogHash)).toBe(catalog);
    expect(hashes.actionCatalogs.has(unknown.payload.actionCatalogHash)).toBe(false);
  });
  it("rejects unsafe target epochs and binds capability identity to exact artifact bytes", () => {
    expect(() => parseTargetEpochs('{"1":9007199254740992}')).toThrow();
    const manifest = { schemaVersion: 1, role: "gateway", commit: "a".repeat(40),
      paidContracts: [], assetActions: [], intentFormats: ["ProviderServiceRegistrationIntentV1"], workerFormats: [] };
    const one = parseReleaseCapabilityManifest(Buffer.from(JSON.stringify(manifest)));
    const two = parseReleaseCapabilityManifest(Buffer.from(JSON.stringify(manifest) + "\n"));
    expect(one.artifactManifestHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(one.artifactManifestHash).not.toEqual(two.artifactManifestHash);
  });
});
