import type { ListingCompany, ListingPriceTerm, ListingStartingPrice, ServiceListingPresentation } from "./types.js";

/*
 * The optional `listing` object of a card's Daski v1 extension: who fulfills
 * the service, the period its price covers, the least a first purchase costs,
 * and what a buyer should know first. Display information only. It is outside every contract hash, binds
 * no commerce and asks nothing of a buyer, so it is read leniently: a
 * malformed part is left out, and never fails the card.
 */

const MAXIMUM_NAME_LENGTH = 80;
const MAXIMUM_POINT_LENGTH = 300;
const MAXIMUM_POINTS = 12;
const MAXIMUM_TERM_COUNT = 120;
const MAXIMUM_URL_LENGTH = 2_048;
const TERM_UNITS = ["day", "month", "year"] as const;

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** One line of text, or null. A lone surrogate is refused: the stored card is hashed. */
function line(value: unknown, maximum: number): string | null {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]|\p{Surrogate}/u.test(value)) return null;
  const clean = value.trim();
  return clean.length > 0 && clean.length <= maximum ? clean : null;
}

/** A credential-free HTTPS URL without a fragment, normalized, or null. */
export function displayUrl(raw: unknown): string | null {
  if (
    typeof raw !== "string" || raw.length === 0 || raw.length > MAXIMUM_URL_LENGTH ||
    raw.includes("#") || /[\s\u0000-\u001f\u007f]/.test(raw)
  ) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || !url.hostname) return null;
  return url.href.length <= MAXIMUM_URL_LENGTH ? url.href : null;
}

function company(value: unknown): ListingCompany | null {
  const item = object(value);
  const name = line(item?.name, MAXIMUM_NAME_LENGTH);
  return item && name
    ? { name, websiteUrl: displayUrl(item.websiteUrl), logoUrl: displayUrl(item.logoUrl) }
    : null;
}

function priceTerm(value: unknown): ListingPriceTerm | null {
  const item = object(value);
  const unit = TERM_UNITS.find((known) => known === item?.unit);
  const count = item?.count;
  return unit && Number.isSafeInteger(count) && Number(count) >= 1 && Number(count) <= MAXIMUM_TERM_COUNT
    ? { unit, count: Number(count) }
    : null;
}

/** A positive whole number of atomic USDC units, or null. */
function startingPrice(value: unknown): ListingStartingPrice | null {
  const item = object(value);
  const amount = item?.amountAtomic;
  return item?.currency === "USDC" && typeof amount === "string" && /^[1-9]\d{0,77}$/.test(amount)
    ? { currency: "USDC", amountAtomic: amount }
    : null;
}

function points(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAXIMUM_POINTS)
    .map((item) => line(item, MAXIMUM_POINT_LENGTH))
    .filter((item): item is string => item !== null);
}

/**
 * The parts of a card's `listing` that are well formed, or undefined when
 * there are none. An absent part has no key, so a card without a listing is
 * stored, and hashes, exactly as it did before listings existed.
 */
export function parseListingPresentation(value: unknown): ServiceListingPresentation | undefined {
  const item = object(value);
  if (!item) return undefined;
  const fulfilledBy = company(item.fulfilledBy);
  const term = priceTerm(item.priceTerm);
  const starting = startingPrice(item.startingPrice);
  const before = object(item.beforeYouBuy);
  const asksFor = points(before?.asksFor);
  const goodToKnow = points(before?.goodToKnow);
  const listing: ServiceListingPresentation = {
    ...(fulfilledBy ? { fulfilledBy } : {}),
    ...(term ? { priceTerm: term } : {}),
    ...(starting ? { startingPrice: starting } : {}),
    ...(asksFor.length + goodToKnow.length > 0 ? { beforeYouBuy: { asksFor, goodToKnow } } : {}),
  };
  return Object.keys(listing).length > 0 ? listing : undefined;
}
