import { describe, expect, it, vi } from "vitest";
import { StandardChainEvidence } from "../src/standardRail/evidence.js";
import { LogScanPositions } from "../src/standardRail/logScanPositions.js";
import type { StandardListing } from "../src/standardRail/types.js";

const token = `0x${"11".repeat(20)}` as const;
const payer = `0x${"22".repeat(20)}` as const;
const nonce = `0x${"ab".repeat(32)}` as const;
const settlement = `0x${"cd".repeat(32)}` as const;
// Older than the listing, so the search has no later block to start from.
const orderCreatedAt = new Date(0);
const listing = {
  manifest: { payload: { splitterActivationBlockNumber: "100" } },
  commitment: { payload: { canonicalToken: token } },
} as unknown as StandardListing;

// The token's authorizationState at the head, and the AuthorizationUsed logs
// the endpoint would return for any range.
type LogRange = { fromBlock: bigint; toBlock: bigint };
type UseLog = { transactionHash: string | null };

function harness(used: boolean, logs: UseLog[]) {
  const head = 25_100n;
  const client = {
    getBlockNumber: vi.fn(async () => head),
    readContract: vi.fn(async () => used),
    getLogs: vi.fn(async (_range: LogRange): Promise<UseLog[]> => logs),
  };
  const evidence = Object.assign(Object.create(StandardChainEvidence.prototype), {
    logScans: new LogScanPositions(),
    config: { manifest: { chainEvidencePolicy: { payload: { maximumLogPageEvents: 100 } } } },
    observe: (_operation: string, work: (endpoint: unknown) => Promise<unknown>) => work({ client }),
  }) as StandardChainEvidence;
  return { evidence, client, head };
}

describe("settlement search of an unpaid authorization", () => {
  it("reads the authorization at the head and scans no logs while it is unused", async () => {
    const h = harness(false, []);
    expect(await h.evidence.findSettlementTransaction({ listing, payer, nonce, orderCreatedAt })).toBeNull();
    expect(h.client.readContract).toHaveBeenCalledOnce();
    expect(h.client.readContract).toHaveBeenCalledWith(expect.objectContaining({
      address: token, functionName: "authorizationState", args: [payer, nonce], blockNumber: h.head,
    }));
    expect(h.client.getLogs).not.toHaveBeenCalled();
  });

  it("scans from the splitter's activation to the same head once an order as old as the listing is used", async () => {
    const h = harness(true, []);
    h.client.getLogs.mockImplementation(async (range: LogRange) =>
      range.fromBlock === 20_101n ? [{ transactionHash: settlement }] : []);
    expect(await h.evidence.findSettlementTransaction({ listing, payer, nonce, orderCreatedAt })).toBe(settlement);
    const ranges = h.client.getLogs.mock.calls.map(([range]) => [range.fromBlock, range.toBlock]);
    expect(ranges).toEqual([[101n, 10_100n], [10_101n, 20_100n], [20_101n, 25_100n]]);
  });

  it("finds nothing for a used authorization with no AuthorizationUsed event, as a cancellation", async () => {
    const h = harness(true, []);
    expect(await h.evidence.findSettlementTransaction({ listing, payer, nonce, orderCreatedAt })).toBeNull();
    expect(h.client.getLogs).toHaveBeenCalled();
  });

  it("still refuses an ambiguous use history", async () => {
    const h = harness(true, []);
    h.client.getLogs.mockImplementationOnce(async () => [{ transactionHash: settlement }, { transactionHash: settlement }]);
    await expect(h.evidence.findSettlementTransaction({ listing, payer, nonce, orderCreatedAt }))
      .rejects.toThrow("Authorization use history is ambiguous");
  });
});
