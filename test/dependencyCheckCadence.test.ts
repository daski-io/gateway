// The dependency checks behind /health/ready run on their own, slower timer;
// servicing admissions and the signer attachment check keep theirs.
import { afterEach, describe, expect, it, vi } from "vitest";
import { StandardRailService } from "../src/standardRail/service.js";

const MINUTE = 60_000;

function service(overrides: { tokenCheck?: () => Promise<void> } = {}) {
  const signer = () => ({ verify: vi.fn(async () => undefined), probe: vi.fn(async () => undefined) });
  const parts = {
    locallyReady: true,
    backgroundStarted: false,
    dependenciesReady: false,
    readinessInterval: null,
    dependencyInterval: null,
    signerProbeInterval: null,
    readinessRetry: null,
    readinessRefresh: null,
    railProfileHash: `0x${"11".repeat(32)}`,
    appConfig: { chainId: 84532, x402Network: "eip155:84532" },
    railConfig: {
      readinessIntervalMs: 5 * MINUTE,
      dependencyCheckIntervalMs: 60 * MINUTE,
      signers: { identity: signer(), sender: signer() },
      screeningPolicy: {
        sanctionsOracle: `0x${"22".repeat(20)}`,
        sanctionsOracleRuntimeCodeHash: `0x${"33".repeat(32)}`,
      },
    },
    store: { assertActiveRail: vi.fn(async () => undefined) },
    facilitator: { assertSupported: vi.fn(async () => undefined) },
    evidence: {
      verifyCanonicalToken: vi.fn(overrides.tokenCheck ?? (async () => undefined)),
      verifyScreeningOracle: vi.fn(async () => undefined),
      verifyScreeningList: vi.fn(async () => undefined),
    },
    assetFederation: { activateAdmissions: vi.fn(async () => undefined) },
    warmPublicProjection: vi.fn(async () => undefined),
    reputationReader: { start: vi.fn(), stop: vi.fn() },
    recovery: { start: vi.fn(), stop: vi.fn(async () => undefined) },
    reputationWorker: { start: vi.fn(), stop: vi.fn(async () => undefined) },
    purchaseResponses: { drain: vi.fn(async () => undefined) },
  };
  const subject = Object.assign(Object.create(StandardRailService.prototype), parts) as StandardRailService;
  return { subject, ...parts };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("dependency check cadence", () => {
  it("checks the dependencies hourly while admissions and signers keep their five minutes", async () => {
    vi.useFakeTimers();
    const s = service();
    s.subject.startBackground();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.evidence.verifyCanonicalToken).toHaveBeenCalledTimes(1);
    expect(s.assetFederation.activateAdmissions).toHaveBeenCalledTimes(1);
    expect(s.subject.areDependenciesReady()).toBe(true);

    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(s.assetFederation.activateAdmissions).toHaveBeenCalledTimes(2);
    expect(s.railConfig.signers.identity.verify).toHaveBeenCalledTimes(1);
    expect(s.railConfig.signers.sender.verify).toHaveBeenCalledTimes(1);
    expect(s.evidence.verifyCanonicalToken).toHaveBeenCalledTimes(1);

    // Just before the hour the last verdict still stands: it has no age limit.
    await vi.advanceTimersByTimeAsync(55 * MINUTE - 1);
    expect(s.evidence.verifyCanonicalToken).toHaveBeenCalledTimes(1);
    expect(s.subject.areDependenciesReady()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.evidence.verifyCanonicalToken).toHaveBeenCalledTimes(2);
    expect(s.evidence.verifyScreeningOracle).toHaveBeenCalledTimes(2);
    expect(s.facilitator.assertSupported).toHaveBeenCalledTimes(2);
    expect(s.assetFederation.activateAdmissions).toHaveBeenCalledTimes(13);
    expect(s.railConfig.signers.identity.verify).toHaveBeenCalledTimes(12);
    expect(s.subject.areDependenciesReady()).toBe(true);
    await s.subject.stop();
  });

  it("marks a failed check unready and retries it within 30 seconds, not an hour later", async () => {
    vi.useFakeTimers();
    let failing = true;
    const s = service({
      tokenCheck: async () => { if (failing) throw new Error("token code changed"); },
    });
    s.subject.startBackground();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.subject.areDependenciesReady()).toBe(false);
    failing = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(s.evidence.verifyCanonicalToken).toHaveBeenCalledTimes(2);
    expect(s.subject.areDependenciesReady()).toBe(true);
    // Recovered: back to the hourly cadence.
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(s.evidence.verifyCanonicalToken).toHaveBeenCalledTimes(2);
    await s.subject.stop();
  });

  it("stops the dependency timer with the service", async () => {
    vi.useFakeTimers();
    const s = service();
    s.subject.startBackground();
    await vi.advanceTimersByTimeAsync(0);
    await s.subject.stop();
    await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);
    expect(s.evidence.verifyCanonicalToken).toHaveBeenCalledTimes(1);
    expect(s.assetFederation.activateAdmissions).toHaveBeenCalledTimes(1);
  });
});
