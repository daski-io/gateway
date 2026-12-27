/**
 * Blocks a later scan re-reads below the last block an earlier scan found no
 * match at or below. Base makes five blocks a second, so this is five
 * minutes: far more than the confirmations the gateway accepts as final for a
 * deposit and than Base's usual safe-head lag, which covers reorgs and an
 * endpoint whose log index trails its head. A first scan can end within a
 * second of its head (orderScanStart), so nothing else allows for that lag.
 * A 30-second revisit still reads its range in one request.
 */
export const LOG_SCAN_OVERLAP_BLOCKS = 1_500n;
const MAXIMUM_POSITIONS = 10_000;

/**
 * How far each order's log search has looked without a match, in process
 * memory. A search that keeps finding nothing (a cancelled authorization)
 * then scans only the blocks after its last scan instead of every block since
 * the order on each recovery visit. A restart or an evicted position costs
 * one first scan again; a scan that found anything, or failed, records
 * nothing, so the next visit reads the same blocks again.
 */
export class LogScanPositions {
  private readonly scanned = new Map<string, bigint>();

  constructor(private readonly maximumPositions = MAXIMUM_POSITIONS) {}

  /** Whether an earlier scan of this search found nothing, so `fromBlock` resumes it. */
  has(key: string): boolean {
    return this.scanned.has(key);
  }

  /** The first block to scan: `origin` on a first search, else just below the last clean scan. */
  fromBlock(key: string, origin: bigint): bigint {
    const through = this.scanned.get(key);
    if (through === undefined) return origin;
    const resume = through + 1n - LOG_SCAN_OVERLAP_BLOCKS;
    return resume > origin ? resume : origin;
  }

  /**
   * Records that a scan from `fromBlock(key, …)` to `through` found no match:
   * with the earlier scans, nothing matches from the origin to `through` (a
   * first scan that started later did so where nothing earlier can match). A
   * lower `through` (an endpoint behind the last one) keeps what is known.
   */
  noMatchThrough(key: string, through: bigint): void {
    const previous = this.scanned.get(key);
    this.scanned.delete(key);
    if (this.scanned.size >= this.maximumPositions) {
      const oldest = this.scanned.keys().next().value;
      if (oldest !== undefined) this.scanned.delete(oldest);
    }
    this.scanned.set(key, previous !== undefined && previous > through ? previous : through);
  }
}
