import { createHash } from "node:crypto";
import { getAddress, type Address } from "viem";
import type { Pool } from "../db/pool.js";
import { logger } from "../util/logger.js";

// The official US Treasury list of Specially Designated Nationals, served by
// OFAC's Sanctions List Service. Chainalysis stopped updating its on-chain
// sanctions oracle after March 18, 2026, so screening also checks every EVM
// address this list names (docs/sanctions-screening.md).
export const OFAC_SDN_XML_URL =
  "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML";

/** About twice the list's size in December 2026 (30 MB), so a runaway
 * response is cut off instead of filling memory. */
const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 180_000;
/** How soon OFAC is tried again while the list is missing or stale. */
const RETRY_MS = 60_000;
/** An unchanged publication is still downloaded and checked this often: its
 * storage location alone never confirms a list for longer. */
const REDOWNLOAD_MS = 24 * 3_600_000;
/** A list OFAC has not confirmed for longer is reported as aging, well before
 * the maximum age stops screening. */
const AGING_MS = 24 * 3_600_000;
/** A new list dropping more than this share of the held list's addresses is
 * logged loudly. It is still applied: OFAC's delistings are real changes. */
const LARGE_DROP = 0.2;

export const SANCTIONS_LIST_LIMITS = {
  maxRefreshIntervalMs: REDOWNLOAD_MS,
  minMaxAgeMs: 3_600_000,
  maxMaxAgeMs: 14 * 24 * 3_600_000,
} as const;

export interface SanctionsListSnapshot {
  /** OFAC's publish date, YYYY-MM-DD. */
  publishDate: string;
  recordCount: number;
  /** sha256 of the document's text. */
  contentSha256: string;
  /** Every distinct EVM address the list names, lowercase and sorted. */
  addresses: readonly string[];
}

export interface SanctionsListStatus {
  source: "ofac-sdn";
  /** aging: usable, but OFAC has not confirmed it for over a day. stale and
   * missing refuse screening. */
  state: "ready" | "aging" | "stale" | "missing";
  publishDate: string | null;
  /** The last time OFAC was seen serving this exact list. */
  verifiedAt: string | null;
  ageSeconds: number | null;
  maxAgeSeconds: number;
  addressCount: number | null;
}

/** The screening the gateway runs against the list before any money moves. */
export interface SanctionsScreeningList {
  /** Resolves when no account is listed; throws SANCTIONS_ADDRESS_REJECTED on a
   * listed account and a plain error when the list cannot be trusted. */
  assertClear(accounts: readonly Address[]): Promise<void>;
  /** Resolves once a list confirmed within the maximum age is loaded. */
  ensureUsable(): Promise<void>;
  status(): SanctionsListStatus;
}

export class SanctionsListUnavailableError extends Error {
  constructor(message: string) {
    super(`Sanctions list is unavailable: ${message}`);
    this.name = "SanctionsListUnavailableError";
  }
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };

function decodeXmlText(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, entity: string) => {
    if (entity.startsWith("#x")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    return ENTITIES[entity] ?? whole;
  });
}

function element(block: string, name: string): string | null {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block);
  return match ? decodeXmlText(match[1]!).trim() : null;
}

/**
 * Reads OFAC's SDN.XML. Refuses a document that is cut short or does not add
 * up: it must close its root element, carry a publish date, and hold exactly
 * as many entries as its record count says. Every identifier whose type
 * starts with "Digital Currency Address" and whose number is a 20-byte hex
 * address is kept, whatever the currency label (ETH, USDT, USDC, ARB, BSC...).
 */
export function parseOfacSdnXml(document: string): SanctionsListSnapshot {
  const text = document.replace(/^\uFEFF/, "");
  if (!/<sdnList[\s>]/.test(text) || !/<\/sdnList>\s*$/.test(text)) {
    throw new Error("SDN document is not a complete sdnList");
  }
  const published = /<Publish_Date>\s*(\d{2})\/(\d{2})\/(\d{4})\s*<\/Publish_Date>/.exec(text);
  if (!published) throw new Error("SDN document has no publish date");
  const [, month, day, year] = published;
  const publishDate = `${year}-${month}-${day}`;
  if (Number.isNaN(Date.parse(`${publishDate}T00:00:00Z`)) ||
    new Date(`${publishDate}T00:00:00Z`).toISOString().slice(0, 10) !== publishDate) {
    throw new Error("SDN document has an invalid publish date");
  }
  const counted = /<Record_Count>\s*(\d+)\s*<\/Record_Count>/.exec(text);
  if (!counted) throw new Error("SDN document has no record count");
  const recordCount = Number(counted[1]);
  const entries = text.match(/<sdnEntry>/g)?.length ?? 0;
  if (!Number.isSafeInteger(recordCount) || recordCount < 1 || entries !== recordCount) {
    throw new Error(`SDN document holds ${entries} entries but declares ${counted[1]}`);
  }
  const addresses = new Set<string>();
  let currencyIds = 0;
  for (const match of text.matchAll(/<id>([\s\S]*?)<\/id>/g)) {
    const type = element(match[1]!, "idType");
    if (!type?.startsWith("Digital Currency Address")) continue;
    currencyIds += 1;
    const number = element(match[1]!, "idNumber");
    if (number && /^0[xX][0-9a-fA-F]{40}$/.test(number)) addresses.add(number.toLowerCase());
  }
  // A changed layout must not drop addresses silently: every digital currency
  // identifier the document declares has to be one this reader parsed.
  const declared = text.match(/<idType>\s*Digital Currency Address/g)?.length ?? 0;
  if (declared !== currencyIds) {
    throw new Error(`SDN document declares ${declared} digital currency identifiers but ${currencyIds} could be read`);
  }
  if (addresses.size === 0) throw new Error("SDN document names no EVM address");
  return {
    publishDate,
    recordCount,
    contentSha256: createHash("sha256").update(document).digest("hex"),
    addresses: [...addresses].sort(),
  };
}

interface LoadedList {
  snapshot: SanctionsListSnapshot;
  set: ReadonlySet<string>;
  /** Where OFAC's export redirected for this publication, when it did. */
  publication: string | null;
  /** The last time OFAC was seen serving this list. */
  verifiedAt: Date;
  /** The last time the document itself was downloaded and checked. */
  downloadedAt: Date;
}

interface ListRow {
  content_sha256: Buffer;
  publish_date: string;
  record_count: number;
  publication: string | null;
  addresses: string[];
  fetched_at: Date;
  verified_at: Date;
}

async function readBounded(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_DOCUMENT_BYTES) throw new Error("SDN document is larger than the bound");
  if (!response.body) throw new Error("SDN response has no body");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_DOCUMENT_BYTES) {
      await reader.cancel();
      throw new Error("SDN document is larger than the bound");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface OfacSanctionsListOptions {
  pool: Pool;
  url: string;
  refreshIntervalMs: number;
  maxAgeMs: number;
  fetch?: typeof fetch;
  now?: () => number;
}

/**
 * The OFAC SDN list the gateway screens against, beside the on-chain oracle.
 *
 * The last good list is kept in the database, so a restart or a new instance
 * screens at once while the stored list is within its maximum age. A
 * background refresh confirms the list hourly: when OFAC's export still
 * redirects to the publication already held, it is confirmed without a
 * download, for at most a day; otherwise the document is downloaded, checked
 * and stored. A list not confirmed within the maximum age is not trusted, and
 * screening then refuses like an oracle outage. A download that fails its
 * checks, or whose publish date is older than the list held, leaves the held
 * list in place.
 */
export class OfacSanctionsList implements SanctionsScreeningList {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly stopped = new AbortController();
  private current: LoadedList | null = null;
  private loading: Promise<void> | null = null;
  private refreshing: Promise<void> | null = null;
  private lastAttemptAt: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: OfacSanctionsListOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.timer || this.stopped.signal.aborted) return;
    void this.refresh().catch(() => undefined);
    this.timer = setInterval(() => {
      void this.refresh().catch(() => undefined);
    }, this.options.refreshIntervalMs);
    this.timer.unref();
    // A missing or stale list is retried every minute, not at the hourly cadence.
    this.retryTimer = setInterval(() => {
      if (!this.usable()) this.retry();
    }, RETRY_MS);
    this.retryTimer.unref();
  }

  /** Stops the timers and abandons any OFAC read in flight. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.retryTimer) clearInterval(this.retryTimer);
    this.timer = null;
    this.retryTimer = null;
    this.stopped.abort();
  }

  /**
   * Loads a usable list before the gateway starts serving, waiting at most
   * timeoutMs. A stored list confirmed within the maximum age needs no OFAC
   * read. Never throws; status() says what it found.
   */
  async warm(timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref();
    });
    await Promise.race([
      this.ensureUsable().catch((error: unknown) => {
        logger.warn("no usable sanctions list at start-up", { error, status: this.status() });
      }),
      waited,
    ]);
    clearTimeout(timer);
  }

  status(): SanctionsListStatus {
    const maxAgeSeconds = Math.floor(this.options.maxAgeMs / 1_000);
    if (!this.current) {
      return {
        source: "ofac-sdn", state: "missing", publishDate: null, verifiedAt: null,
        ageSeconds: null, maxAgeSeconds, addressCount: null,
      };
    }
    const ageMs = Math.max(0, this.now() - this.current.verifiedAt.getTime());
    return {
      source: "ofac-sdn",
      state: ageMs > this.options.maxAgeMs ? "stale" : ageMs > AGING_MS ? "aging" : "ready",
      publishDate: this.current.snapshot.publishDate,
      verifiedAt: this.current.verifiedAt.toISOString(),
      ageSeconds: Math.floor(ageMs / 1_000),
      maxAgeSeconds,
      addressCount: this.current.snapshot.addresses.length,
    };
  }

  async ensureUsable(): Promise<void> {
    await this.load();
    if (this.usable()) return;
    if (this.refreshing) await this.refreshing;
    else if (this.dueForRetry()) await this.refresh();
    if (!this.usable()) throw new SanctionsListUnavailableError(this.status().state);
  }

  async assertClear(accounts: readonly Address[]): Promise<void> {
    await this.load();
    const list = this.current;
    if (!list || !this.usable()) {
      // Never wait on OFAC while a buyer waits: retry behind the refusal.
      this.retry();
      throw new SanctionsListUnavailableError(this.status().state);
    }
    if (accounts.some((account) => list.set.has(getAddress(account).toLowerCase()))) {
      throw new Error("SANCTIONS_ADDRESS_REJECTED");
    }
  }

  /** Confirms the held list against OFAC, downloading a new publication. */
  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.lastAttemptAt = this.now();
    this.refreshing = this.refreshOnce()
      .catch((error: unknown) => {
        if (this.stopped.signal.aborted) throw error;
        const status = this.status();
        logger.error(status.state === "aging" || status.state === "stale"
          ? "sanctions list refresh failed and OFAC has not confirmed the list for over a day; screening refuses at the maximum age"
          : "sanctions list refresh failed; the held list stays", { error, status });
        throw error;
      })
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }

  private dueForRetry(): boolean {
    return this.lastAttemptAt === null || this.now() - this.lastAttemptAt >= RETRY_MS;
  }

  private retry(): void {
    if (!this.refreshing && this.dueForRetry()) void this.refresh().catch(() => undefined);
  }

  private usable(): boolean {
    return this.current !== null &&
      this.now() - this.current.verifiedAt.getTime() <= this.options.maxAgeMs;
  }

  private load(): Promise<void> {
    if (this.current) return Promise.resolve();
    if (this.loading) return this.loading;
    this.loading = this.options.pool.query<ListRow>(
      `SELECT content_sha256,to_char(publish_date,'YYYY-MM-DD') AS publish_date,record_count,
              publication,addresses,fetched_at,verified_at
         FROM standard_sanctions_lists WHERE source='ofac-sdn'
        ORDER BY publish_date DESC,verified_at DESC LIMIT 1`,
    ).then(({ rows }) => {
      const row = rows[0];
      if (row && !this.current) this.current = fromRow(row);
    }).finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private signal(timeoutMs: number): AbortSignal {
    return AbortSignal.any([this.stopped.signal, AbortSignal.timeout(timeoutMs)]);
  }

  private async refreshOnce(): Promise<void> {
    await this.load();
    const verifiedAt = new Date(this.now());
    // The export usually redirects to the publication's storage; when it
    // answers with the document itself, this same read downloads it.
    const probe = await this.fetchImpl(this.options.url, {
      redirect: "manual",
      signal: this.signal(DOWNLOAD_TIMEOUT_MS),
    });
    let document: Response;
    let publication: string | null = null;
    if (probe.status >= 300 && probe.status < 400) {
      await probe.body?.cancel();
      const location = probe.headers.get("location");
      if (!location) throw new Error(`SDN export answered ${probe.status} without a location`);
      const target = new URL(location, this.options.url);
      if (target.protocol !== "https:") throw new Error("SDN export redirected to a non-HTTPS location");
      publication = `${target.origin}${target.pathname}`;
      const held = this.current;
      if (held && held.publication === publication &&
        verifiedAt.getTime() - held.downloadedAt.getTime() < REDOWNLOAD_MS) {
        await this.confirm(held, verifiedAt, false);
        return;
      }
      document = await this.fetchImpl(target.href, {
        redirect: "error",
        signal: this.signal(DOWNLOAD_TIMEOUT_MS),
      });
    } else {
      document = probe;
    }
    if (!document.ok) {
      await document.body?.cancel();
      throw new Error(`SDN download answered ${document.status}`);
    }
    const snapshot = parseOfacSdnXml(await readBounded(document));
    const held = this.current;
    if (held && snapshot.publishDate < held.snapshot.publishDate) {
      throw new Error(
        `SDN download is older (${snapshot.publishDate}) than the held list (${held.snapshot.publishDate})`,
      );
    }
    if (held && held.snapshot.contentSha256 === snapshot.contentSha256) {
      await this.confirm({ ...held, publication: publication ?? held.publication }, verifiedAt, true);
      return;
    }
    await this.options.pool.query(
      `INSERT INTO standard_sanctions_lists
         (source,content_sha256,publish_date,record_count,publication,addresses,fetched_at,verified_at)
       VALUES('ofac-sdn',$1,$2::date,$3,$4,$5,$6,$6)
       ON CONFLICT (source,content_sha256) DO UPDATE
         SET verified_at=GREATEST(standard_sanctions_lists.verified_at,EXCLUDED.verified_at),
             fetched_at=GREATEST(standard_sanctions_lists.fetched_at,EXCLUDED.fetched_at),
             publication=COALESCE(EXCLUDED.publication,standard_sanctions_lists.publication)`,
      [Buffer.from(snapshot.contentSha256, "hex"), snapshot.publishDate, snapshot.recordCount,
        publication, snapshot.addresses, verifiedAt],
    );
    // This instance's own download: newer or the same publication date, so
    // it replaces the held list whatever another instance's clock recorded.
    const set = new Set(snapshot.addresses);
    this.current = { snapshot, set, publication, verifiedAt, downloadedAt: verifiedAt };
    const added = held ? snapshot.addresses.filter((address) => !held.set.has(address)).length : null;
    const removed = held ? held.snapshot.addresses.filter((address) => !set.has(address)).length : null;
    if (held && removed !== null && removed > held.snapshot.addresses.length * LARGE_DROP) {
      logger.error("sanctions list dropped many addresses; applied as published, check OFAC's notices", {
        publishDate: snapshot.publishDate, removed, addressCount: snapshot.addresses.length,
      });
    }
    logger.info("sanctions list updated", {
      publishDate: snapshot.publishDate, addressCount: snapshot.addresses.length, added, removed,
    });
  }

  private async confirm(list: LoadedList, verifiedAt: Date, downloaded: boolean): Promise<void> {
    await this.options.pool.query(
      `UPDATE standard_sanctions_lists
          SET verified_at=GREATEST(verified_at,$2),
              fetched_at=CASE WHEN $4 THEN GREATEST(fetched_at,$2) ELSE fetched_at END,
              publication=COALESCE($3,publication)
        WHERE source='ofac-sdn' AND content_sha256=$1`,
      [Buffer.from(list.snapshot.contentSha256, "hex"), verifiedAt, list.publication, downloaded],
    );
    this.current = {
      ...list,
      verifiedAt: verifiedAt > list.verifiedAt ? verifiedAt : list.verifiedAt,
      downloadedAt: downloaded ? verifiedAt : list.downloadedAt,
    };
  }
}

function fromRow(row: ListRow): LoadedList {
  const addresses = [...row.addresses].sort();
  return {
    snapshot: {
      publishDate: row.publish_date,
      recordCount: row.record_count,
      contentSha256: row.content_sha256.toString("hex"),
      addresses,
    },
    set: new Set(addresses),
    publication: row.publication,
    verifiedAt: row.verified_at,
    downloadedAt: row.fetched_at,
  };
}
