import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { baseSepolia } from "viem/chains";
import type { Address } from "viem";
import { createPool, runMigrations, type Pool } from "../src/db/pool.js";
import type { StandardRailConfig } from "../src/standardRail/config.js";
import { StandardChainEvidence } from "../src/standardRail/evidence.js";
import { OfacSanctionsList, parseOfacSdnXml } from "../src/standardRail/sanctionsList.js";
import { localGatewaySigners } from "../src/standardRail/signer.js";

const databaseUrl = process.env.DATABASE_URL_TEST ?? "postgresql://postgres:password@localhost:5433/daski_gateway_test";
const EXPORT = "https://sanctions.example/api/exports/SDN.XML";
const HOUR = 3_600_000;
const MAX_AGE = 7 * 24 * HOUR;

// The 45 EVM addresses on OFAC's SDN list of December 18, 2026 for which the
// Chainalysis Base oracle (last updated March 18, 2026) answered false.
const MISSED_BY_ORACLE = [
  "0x038989cbb1710c72b9920dc4fa529158f463e72c",
  "0x12ea80238c7d805d003ce793594e92d84a6f4e8d",
  "0x14779cec0b117d5194c750c55ea1f42086631964",
  "0x1b8579cf6ab12ea6b74ac5fa41f3829a3cb61e6e",
  "0x1cab8177ace78b1b6b1c393371f4f2dcae40cbeb",
  "0x1d19b52b54e7ef5ea1a4b40b616165e798eac9f8",
  "0x252a8bd2319d8a555b872990601221b3a2053bce",
  "0x2711d73d559f62f4f855ee21f38378f528e07985",
  "0x2c7dcd774b33e10367f7d6385479e04f97d179dc",
  "0x32da24ca413f3e7b53145d4737e172c3bdf81e3e",
  "0x4060cbf80734193f521a3cc6fd4e985df2825279",
  "0x4f428c11dc82388fa5136d636e613ad923eb700b",
  "0x56de1527136f76a809e5b14ded6103eecd072ba7",
  "0x57ec89a0c056163a0314e413320f9b3abe761259",
  "0x5d5b5dafecbf31bdb08bfd3edad4f2694372d0ef",
  "0x6b0736fed0634e15e19cc57fba19cd179c13abca",
  "0x6b69e2a7545c166417a80c61a77562052bffa9c5",
  "0x6fac4d18c912343bf86fa7049364dd4e424ab9c0",
  "0x761edd5e4546229a0bd35ae99b4d3d01cf4a3510",
  "0x7ced75026204ac29c34bea98905d4c949f27361e",
  "0x7f03679b56d8772530efa516b58bb83d4829e881",
  "0x8694ed130432be2cd3efff2e4d9dc52351dc7423",
  "0x8ac5381fcd9e7395d14e02986c344aada84b4bc6",
  "0x8d79c73daae8630c88de372ba8f57592fa987607",
  "0x8dce2aac0de82bdcaf6b4373b79f94331b8e4995",
  "0x9697749a9e8d6c119d8eeb0d6268a1b99c40684c",
  "0x9dd7fa4b4950154f7e75bdd8a77266b99b94ec08",
  "0xa40cfbfc8534ffc84e20a7d8bbc3729b26a35f6f",
  "0xac4cc4b68ea24bbfaac8fd127b67ed445accce22",
  "0xb338962b92cd818d6aef0a32a9ecd01212a71f33",
  "0xb5a69da691670f62510793f79a9b36c7db1a7b7c",
  "0xbb69e01921b17cd22080968bcc96ba6115da6062",
  "0xbd3276f265b83b5e828c05f46cde9d10a1521a24",
  "0xc103b7dc095c904b92081eef0c1640081ec01c10",
  "0xd81414abc631c6cadae1c6198b0c2b15a9b4fde5",
  "0xd8500c631dc32fa18645b7436344a99e4825e10e",
  "0xe05f529f5284d75624eba386cb716928c3b54a2a",
  "0xe1e4c5e5ed8f03ae61b581e2def126025f2b9401",
  "0xe4c9a7f68b1eba4508f54f07f7378847318dd1a3",
  "0xeb507efa9ee692a4c774ad1de9f3cb26fc459da3",
  "0xef85a6fafa5942a964dc618e94e230881d29ce2a",
  "0xf1c4c44d2dcbcfa704349e3b57628dbd8404e597",
  "0xf2235d55b2950a0b1317469d72d07ae65b2e27cb",
  "0xf4377eda661e04b6dda78969796ed31658d602d4",
  "0xf45ecc3a59c7911181c659ce9115854c6175be91",
];
const CLEAR = "0x1111111111111111111111111111111111111111";

interface Entry { uid: number; ids: Array<{ type: string; number: string }> }

function sdnXml(entries: Entry[], options: { publishDate?: string; recordCount?: number; truncate?: boolean } = {}): string {
  const body = entries.map((entry) => [
    "  <sdnEntry>",
    `    <uid>${entry.uid}</uid>`,
    "    <lastName>EXAMPLE &amp; CO</lastName>",
    "    <sdnType>Entity</sdnType>",
    "    <idList>",
    ...entry.ids.map((id, index) => [
      "      <id>",
      `        <uid>${entry.uid * 100 + index}</uid>`,
      `        <idType>${id.type}</idType>`,
      `        <idNumber>${id.number}</idNumber>`,
      "      </id>",
    ].join("\n")),
    "    </idList>",
    "  </sdnEntry>",
  ].join("\n")).join("\n");
  const document = [
    "<?xml version=\"1.0\" standalone=\"yes\"?>",
    "<sdnList xmlns=\"https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/XML\">",
    "  <publshInformation>",
    `    <Publish_Date>${options.publishDate ?? "12/18/2026"}</Publish_Date>`,
    `    <Record_Count>${options.recordCount ?? entries.length}</Record_Count>`,
    "  </publshInformation>",
    body,
    "</sdnList>",
    "",
  ].join("\n");
  return options.truncate ? document.slice(0, document.length - 40) : document;
}

const eth = (number: string) => ({ type: "Digital Currency Address - ETH", number });

function listOf(addresses: readonly string[], options: { publishDate?: string } = {}): string {
  return sdnXml([
    { uid: 1, ids: [{ type: "Registration Number", number: "12345" }] },
    { uid: 2, ids: addresses.map(eth) },
  ], options);
}

let admin: Pool;
let pool: Pool;
let schema: string;

beforeEach(async () => {
  schema = `sanctions_list_${randomUUID().replaceAll("-", "")}`;
  admin = createPool({ connectionString: databaseUrl, max: 1 });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  pool = createPool({ connectionString: databaseUrl, searchPath: `${schema},public`, max: 4 });
  await runMigrations(pool);
});

afterEach(async () => {
  await pool?.end();
  await admin?.query(`DROP SCHEMA "${schema}" CASCADE`);
  await admin?.end();
});

/** OFAC's export: a redirect to the current publication, which serves the document. */
function ofac(initial: { publication: string; document: string }) {
  const state = { ...initial, probes: 0, downloads: 0, fail: false };
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    if (state.fail) throw new TypeError("fetch failed");
    const url = String(input);
    if (url === EXPORT) {
      expect(init?.redirect).toBe("manual");
      state.probes += 1;
      return new Response(null, {
        status: 302,
        headers: { location: `https://bucket.example/Published/${state.publication}/SDN.XML?X-Amz-Signature=${randomUUID()}` },
      });
    }
    expect(url.startsWith(`https://bucket.example/Published/${state.publication}/SDN.XML?`)).toBe(true);
    state.downloads += 1;
    return new Response(state.document, { status: 200, headers: { "content-type": "text/xml" } });
  });
  return { state, fetch: fetchImpl as unknown as typeof fetch };
}

function list(fetchImpl: typeof fetch, clock: { now: number }) {
  return new OfacSanctionsList({
    pool, url: EXPORT, refreshIntervalMs: HOUR, maxAgeMs: MAX_AGE, fetch: fetchImpl, now: () => clock.now,
  });
}

describe("OFAC SDN document", () => {
  it("keeps every 20-byte hex digital currency address, whatever the currency label, lowercase", () => {
    const snapshot = parseOfacSdnXml(sdnXml([
      { uid: 1, ids: [
        { type: "Digital Currency Address - USDT", number: "0x2F389CE8BD8FF92DE3402FFCE4691D17FC4F6535" },
        { type: "Digital Currency Address - USDT", number: "1KUUJPkyDhamZXgpsyXqNGc3x1QPXtdhgz" },
        { type: "Digital Currency Address - XBT", number: "12HQDsicffSBaYdJ6BhnE22sfjTESmmzKx" },
        { type: "Digital Currency Address - ARB", number: " 0x19aa5fe80d33a56d56c78e82ea5e50e5d80b4dff " },
      ] },
      { uid: 2, ids: [
        { type: "Digital Currency Address - ETH", number: "0x2f389ce8bd8ff92de3402ffce4691d17fc4f6535" },
        { type: "Legal Entity Number", number: "0x7777777777777777777777777777777777777777" },
        { type: "Digital Currency Address - ETH", number: "0x123" },
      ] },
    ]));
    expect(snapshot).toMatchObject({
      publishDate: "2026-12-18",
      recordCount: 2,
      addresses: [
        "0x19aa5fe80d33a56d56c78e82ea5e50e5d80b4dff",
        "0x2f389ce8bd8ff92de3402ffce4691d17fc4f6535",
      ],
    });
    expect(snapshot.contentSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses a document that is cut short, miscounted, undated or names no EVM address", () => {
    const entries = [{ uid: 1, ids: [eth(CLEAR)] }];
    expect(() => parseOfacSdnXml(sdnXml(entries, { truncate: true }))).toThrow("not a complete sdnList");
    expect(() => parseOfacSdnXml(sdnXml(entries, { recordCount: 2 }))).toThrow("holds 1 entries but declares 2");
    expect(() => parseOfacSdnXml(sdnXml(entries, { publishDate: "2026-12-18" }))).toThrow("no publish date");
    expect(() => parseOfacSdnXml(sdnXml(entries, { publishDate: "13/45/2026" }))).toThrow("invalid publish date");
    expect(() => parseOfacSdnXml(sdnXml([{ uid: 1, ids: [{ type: "Registration Number", number: "1" }] }])))
      .toThrow("names no EVM address");
    expect(() => parseOfacSdnXml("<html>Service unavailable</html>")).toThrow("not a complete sdnList");
  });

  it("refuses a layout it cannot fully read instead of dropping addresses", () => {
    const document = sdnXml([{ uid: 1, ids: [eth(CLEAR), eth(MISSED_BY_ORACLE[0]!)] }]);
    expect(() => parseOfacSdnXml(document.replace("<id>\n        <uid>101</uid>", "<id kind=\"x\">\n        <uid>101</uid>")))
      .toThrow("declares 2 digital currency identifiers but 1 could be read");
    expect(parseOfacSdnXml(sdnXml([{ uid: 1, ids: [eth(`0X${"AB".repeat(20)}`)] }])).addresses)
      .toEqual([`0x${"ab".repeat(20)}`]);
  });
});

describe("OFAC sanctions list", () => {
  it("loads the list before serving, and starts without one when OFAC is unreachable", async () => {
    const clock = { now: Date.parse("2026-12-18T20:00:00Z") };
    const network = ofac({ publication: "p1", document: listOf(MISSED_BY_ORACLE) });
    const subject = list(network.fetch, clock);
    await subject.warm(5_000);
    expect(subject.status().state).toBe("ready");

    network.state.fail = true;
    const restarted = list(network.fetch, clock);
    await restarted.warm(5_000);
    expect(network.state.probes).toBe(1);
    expect(restarted.status().state).toBe("ready");

    await pool.query("DELETE FROM standard_sanctions_lists");
    const empty = list(network.fetch, clock);
    await expect(empty.warm(5_000)).resolves.toBeUndefined();
    expect(empty.status().state).toBe("missing");
  });

  it("refuses every address the stale oracle missed on December 18, 2026, and clears others", async () => {
    const clock = { now: Date.parse("2026-12-18T20:00:00Z") };
    const network = ofac({ publication: "p1", document: listOf(MISSED_BY_ORACLE) });
    const subject = list(network.fetch, clock);
    await subject.ensureUsable();
    for (const address of MISSED_BY_ORACLE) {
      await expect(subject.assertClear([CLEAR as Address, address as Address]))
        .rejects.toThrow("SANCTIONS_ADDRESS_REJECTED");
    }
    await expect(subject.assertClear([CLEAR as Address])).resolves.toBeUndefined();
    expect(subject.status()).toEqual({
      source: "ofac-sdn", state: "ready", publishDate: "2026-12-18", verifiedAt: "2026-12-18T20:00:00.000Z",
      ageSeconds: 0, maxAgeSeconds: 604_800, addressCount: 45,
    });
  });

  it("refuses screening with no list, without waiting on OFAC, then screens once it has one", async () => {
    const clock = { now: Date.parse("2026-12-18T20:00:00Z") };
    const network = ofac({ publication: "p1", document: listOf([MISSED_BY_ORACLE[0]!]) });
    network.state.fail = true;
    const subject = list(network.fetch, clock);
    await expect(subject.assertClear([CLEAR as Address])).rejects.toThrow("Sanctions list is unavailable: missing");
    // The refusal started one OFAC read; it failed, and OFAC is not tried again within the minute.
    await expect(subject.ensureUsable()).rejects.toThrow("fetch failed");
    await expect(subject.ensureUsable()).rejects.toThrow("Sanctions list is unavailable: missing");
    expect(subject.status().state).toBe("missing");
    network.state.fail = false;
    await expect(subject.assertClear([CLEAR as Address])).rejects.toThrow("Sanctions list is unavailable: missing");
    expect(network.state.probes).toBe(0);
    clock.now += 60_000;
    await subject.ensureUsable();
    await expect(subject.assertClear([CLEAR as Address])).resolves.toBeUndefined();
  });

  it("starts from the stored list without reaching OFAC", async () => {
    const clock = { now: Date.parse("2026-12-18T20:00:00Z") };
    const network = ofac({ publication: "p1", document: listOf(MISSED_BY_ORACLE) });
    await list(network.fetch, clock).ensureUsable();
    network.state.fail = true;
    clock.now += 2 * HOUR;
    const restarted = list(network.fetch, clock);
    await expect(restarted.assertClear([MISSED_BY_ORACLE[3] as Address])).rejects.toThrow("SANCTIONS_ADDRESS_REJECTED");
    await restarted.ensureUsable();
    expect(restarted.status()).toMatchObject({ state: "ready", ageSeconds: 7_200, addressCount: 45 });
  });

  it("confirms an unchanged publication without downloading it, and takes a new one with its removals", async () => {
    const clock = { now: Date.parse("2026-12-18T20:00:00Z") };
    const [first, second, third] = MISSED_BY_ORACLE as [string, string, string];
    const network = ofac({ publication: "p1", document: listOf([first, second]) });
    const subject = list(network.fetch, clock);
    await subject.refresh();
    expect(network.state).toMatchObject({ probes: 1, downloads: 1 });

    clock.now += HOUR;
    await subject.refresh();
    expect(network.state).toMatchObject({ probes: 2, downloads: 1 });
    expect(subject.status().verifiedAt).toBe("2026-12-18T21:00:00.000Z");

    clock.now += HOUR;
    network.state.publication = "p2";
    network.state.document = listOf([second, third], { publishDate: "12/19/2026" });
    await subject.refresh();
    expect(network.state).toMatchObject({ probes: 3, downloads: 2 });
    expect(subject.status()).toMatchObject({ publishDate: "2026-12-19", addressCount: 2 });
    await expect(subject.assertClear([first as Address])).resolves.toBeUndefined();
    await expect(subject.assertClear([third as Address])).rejects.toThrow("SANCTIONS_ADDRESS_REJECTED");

    const stored = await pool.query("SELECT count(*)::int AS lists FROM standard_sanctions_lists");
    expect(stored.rows[0].lists).toBe(2);
  });

  it("downloads an unchanged publication again after a day, reports a day-old list as aging, and refuses an HTTP redirect", async () => {
    const clock = { now: Date.parse("2026-12-18T20:00:00Z") };
    const network = ofac({ publication: "p1", document: listOf([MISSED_BY_ORACLE[0]!]) });
    const subject = list(network.fetch, clock);
    await subject.refresh();
    clock.now += 23 * HOUR;
    await subject.refresh();
    expect(network.state).toMatchObject({ probes: 2, downloads: 1 });
    // The same storage location now holds a document naming another address.
    network.state.document = listOf([MISSED_BY_ORACLE[1]!]);
    clock.now += HOUR;
    await subject.refresh();
    expect(network.state).toMatchObject({ probes: 3, downloads: 2 });
    await expect(subject.assertClear([MISSED_BY_ORACLE[1] as Address])).rejects.toThrow("SANCTIONS_ADDRESS_REJECTED");
    const stored = await pool.query("SELECT fetched_at,verified_at FROM standard_sanctions_lists ORDER BY verified_at DESC LIMIT 1");
    expect(stored.rows[0].fetched_at.toISOString()).toBe("2026-12-19T20:00:00.000Z");

    network.state.fail = true;
    clock.now += 25 * HOUR;
    await expect(subject.refresh()).rejects.toThrow("fetch failed");
    expect(subject.status()).toMatchObject({ state: "aging", ageSeconds: 25 * 3_600 });
    await expect(subject.assertClear([CLEAR as Address])).resolves.toBeUndefined();

    const insecure = list((async () => new Response(null, {
      status: 302, headers: { location: "http://bucket.example/Published/p9/SDN.XML" },
    })) as unknown as typeof fetch, clock);
    await pool.query("DELETE FROM standard_sanctions_lists");
    await expect(insecure.refresh()).rejects.toThrow("non-HTTPS location");
  });

  it("keeps the held list through failed or older downloads, and stops trusting it after the maximum age", async () => {
    const clock = { now: Date.parse("2026-12-18T20:00:00Z") };
    const network = ofac({ publication: "p1", document: listOf(MISSED_BY_ORACLE) });
    const subject = list(network.fetch, clock);
    await subject.ensureUsable();

    network.state.publication = "p2";
    network.state.document = "<sdnList><publshInformation>";
    await expect(subject.refresh()).rejects.toThrow("not a complete sdnList");
    network.state.document = listOf([CLEAR], { publishDate: "12/17/2026" });
    await expect(subject.refresh()).rejects.toThrow("older (2026-12-17) than the held list (2026-12-18)");
    network.state.fail = true;
    await expect(subject.refresh()).rejects.toThrow("fetch failed");
    expect(subject.status()).toMatchObject({ state: "ready", addressCount: 45 });

    clock.now += MAX_AGE + 1_000;
    expect(subject.status()).toMatchObject({ state: "stale", ageSeconds: 604_801 });
    await expect(subject.assertClear([CLEAR as Address])).rejects.toThrow("Sanctions list is unavailable: stale");
    // The refusal retried OFAC behind it; that read failed, and the next waits a minute.
    await expect(subject.ensureUsable()).rejects.toThrow("Sanctions list is unavailable: stale");

    network.state.fail = false;
    clock.now += 60_000;
    network.state.publication = "p1";
    network.state.document = listOf(MISSED_BY_ORACLE);
    await subject.ensureUsable();
    await expect(subject.assertClear([CLEAR as Address])).resolves.toBeUndefined();
  });

  it("refuses a listed account before reading the chain", async () => {
    const clock = { now: Date.parse("2026-12-18T20:00:00Z") };
    const network = ofac({ publication: "p1", document: listOf(MISSED_BY_ORACLE) });
    const sanctionsList = list(network.fetch, clock);
    await sanctionsList.ensureUsable();
    const evidence = new StandardChainEvidence({
      evidenceRpcUrls: ["https://rpc.invalid"],
      signers: localGatewaySigners(`0x${"11".repeat(32)}`),
      finalityConfirmations: 12,
    } as unknown as StandardRailConfig, baseSepolia, { run: (work: () => Promise<unknown>) => work() } as never,
    sanctionsList);
    const chainRead = vi.spyOn(evidence as unknown as { observe: () => Promise<unknown> }, "observe");
    await expect(evidence.assertNotSanctioned(
      "0x3333333333333333333333333333333333333333",
      `0x${"44".repeat(32)}`,
      [CLEAR as Address, MISSED_BY_ORACLE[10] as Address],
    )).rejects.toThrow("SANCTIONS_ADDRESS_REJECTED");
    expect(chainRead).not.toHaveBeenCalled();
  });
});
