import { LOG_BLOCK_WINDOW } from "./chainLogPagination.js";

/**
 * Base's block rate since its 0.2-second blocks. It only places the first
 * guess: the authorization's state at the guessed block decides, so another
 * rate costs reads or blocks, never a missed event.
 */
const BLOCKS_PER_SECOND = 5;
/** Time before the order's creation the first guess allows for clock and block-time differences. */
export const ORDER_SCAN_MARGIN_SECONDS = 300;
/** Guesses at 1, 4 and 16 times the first distance: enough for blocks ten times faster. */
const MAXIMUM_GUESSES = 3;
const STEP_BACK = 4n;

/**
 * The first block one order's authorization search has to read.
 *
 * An authorization's nonce is made for its order from 32 random bytes and is
 * first shown to the buyer once the order is stored, so nothing on chain names
 * it earlier. A search from the listing's activation (`origin`) reads all the
 * blocks the listing sold in before that: 43 log requests per day of age.
 *
 * The order's age places a block shortly before its creation, and the token
 * confirms it: a used or cancelled authorization never becomes unused again,
 * so where it is still unused, no such event lies at or below. The answer is
 * therefore safe whatever the clocks and the block rate were. Without a
 * confirmed block it is `origin`, and never one before it.
 */
export async function orderScanStart(args: {
  origin: bigint;
  /** The last block the search reads, where the authorization is used. */
  toBlock: bigint;
  orderCreatedAt: Date;
  /** Whether the authorization is still unused at the end of this block. */
  unusedAt(blockNumber: bigint): Promise<boolean>;
}): Promise<bigint> {
  // One request reads it all: a confirmation would cost as much as it saves.
  if (args.toBlock - args.origin < LOG_BLOCK_WINDOW) return args.origin;
  const age = (Date.now() - args.orderCreatedAt.getTime()) / 1_000;
  if (!Number.isFinite(age)) return args.origin;
  let distance = BigInt(Math.ceil((Math.max(0, age) + ORDER_SCAN_MARGIN_SECONDS) * BLOCKS_PER_SECOND));
  for (let guess = 0; guess < MAXIMUM_GUESSES; guess += 1) {
    const before = args.toBlock - distance;
    if (before < args.origin) return args.origin;
    if (await args.unusedAt(before)) return before + 1n;
    distance *= STEP_BACK;
  }
  return args.origin;
}
