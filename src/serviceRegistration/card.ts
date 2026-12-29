import type { Hex } from "viem";
import { canonicalHash } from "../standardRail/canonical.js";
import {
  compileClosedRequestSchema,
  compileClosedResponseSchema,
} from "../standardRail/schema.js";
import type {
  FreeSkillFileInput,
  ProviderServiceCard,
  PublishedSkillContract,
  SupplementarySkillPresentation,
} from "./types.js";
import {
  parseAssetAction,
  parseUsdcPricing,
} from "./contractValidation.js";
import { parseListingPresentation } from "./listingPresentation.js";

export const DASKI_CONTRACT_EXTENSION_URI = "https://daski.io/a2a/v2";
const DASKI_SERVICE_EXTENSION_URI = "https://daski.io/a2a/v1";

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function closed(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  const found = record(value, label);
  if (keys.some((key) => !Object.hasOwn(found, key))) {
    throw new Error(`${label} fields are invalid`);
  }
  return found;
}

function text(value: unknown, label: string, maximum: number): string {
  if (
    typeof value !== "string" || value.length < 1 ||
    value.length > maximum || /[\u0000-\u001f\u007f]/.test(value)
  ) throw new Error(`${label} is invalid`);
  return value;
}

// Long-form presentation copy: tabs and newlines are legitimate content;
// every other control character stays banned.
function multilineText(value: unknown, label: string, maximum: number): string {
  if (
    typeof value !== "string" || value.length < 1 ||
    value.length > maximum ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)
  ) throw new Error(`${label} is invalid`);
  return value;
}

function normalizedId(value: unknown, label: string, maximum: number): string {
  const found = text(value, label, maximum);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(found)) throw new Error(`${label} is invalid`);
  return found;
}

function hash(value: unknown, label: string): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`${label} must be bytes32`);
  }
  return value.toLowerCase() as Hex;
}

// Tags, examples and jurisdictions are relayed verbatim to buyer agents, so
// they carry the same control-character ban as every other short text field.
function stringArray(value: unknown, label: string, maximum = 64): string[] {
  if (
    !Array.isArray(value) || value.length > maximum ||
    value.some((item) =>
      typeof item !== "string" || item.length < 1 || item.length > 256 ||
      /[\u0000-\u001f\u007f]/.test(item))
  ) throw new Error(`${label} is invalid`);
  return value as string[];
}

function booleanValue(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} must be boolean`);
  return value;
}

function sameOriginUrl(value: unknown, label: string, origin: string): string {
  const parsed = new URL(text(value, label, 2_048));
  if (
    parsed.protocol !== "https:" || parsed.origin !== origin ||
    parsed.username || parsed.password || parsed.hash
  ) throw new Error(`${label} must be same-origin HTTPS`);
  return parsed.toString();
}
function httpsUrl(value: unknown, label: string): string {
  const parsed = new URL(text(value, label, 2_048));
  if (
    parsed.protocol !== "https:" ||
    parsed.username || parsed.password || parsed.hash
  ) throw new Error(`${label} must be credential-free HTTPS`);
  return parsed.toString();
}


function parseContract(
  raw: unknown,
  serviceSlug: string,
  serviceVersion: string,
  skillId: string,
  expectedHash: Hex,
): PublishedSkillContract["contract"] {
  const value = closed(raw, [
    "inputSchema", "resultSchema", "pricing", "paymentRequired",
    "requiresAssetOwnership", "assetType", "fulfillmentMode", "purchaseReadiness",
    "capacity", "deadlines", "assetAction",
  ], "skill contract");
  const inputSchema = record(value.inputSchema, "skill input schema");
  const resultSchema = record(value.resultSchema, "skill result schema");
  compileClosedRequestSchema(inputSchema);
  compileClosedResponseSchema(resultSchema);
  const paymentRequired = booleanValue(value.paymentRequired, "paymentRequired");
  const pricing = parseUsdcPricing(value.pricing, paymentRequired);
  const requiresAssetOwnership = booleanValue(
    value.requiresAssetOwnership,
    "requiresAssetOwnership",
  );
  const fulfillmentMode = text(value.fulfillmentMode, "fulfillment mode", 16);
  if (value.purchaseReadiness !== null && value.purchaseReadiness !== "payer_dns") {
    throw new Error("purchase readiness policy is invalid");
  }
  if (!["automated", "human", "hybrid"].includes(fulfillmentMode)) {
    throw new Error("fulfillment mode is invalid");
  }
  if (
    value.assetType !== null &&
    (typeof value.assetType !== "string" || value.assetType.length > 128)
  ) throw new Error("skill asset type is invalid");
  const assetType = value.assetType as string | null;
  const capacity = closed(value.capacity, ["maxOpenOrders"], "skill capacity");
  if (
    !Number.isSafeInteger(capacity.maxOpenOrders) ||
    (capacity.maxOpenOrders as number) < 1 ||
    (capacity.maxOpenOrders as number) > 100_000
  ) throw new Error("skill capacity is invalid");
  const deadlines = record(value.deadlines, "skill deadlines");
  if (
    Object.keys(deadlines).some((key) =>
      !["dispatchSeconds", "fulfillmentSeconds"].includes(key)) ||
    Object.values(deadlines).some((seconds) =>
      !Number.isSafeInteger(seconds) || (seconds as number) < 1 ||
      (seconds as number) > 31_536_000)
  ) throw new Error("skill deadlines are invalid");
  const assetAction = parseAssetAction({
    raw: value.assetAction,
    inputSchema,
    requiresAssetOwnership,
    assetType,
  });
  const contract = {
    ...value,
    inputSchema,
    resultSchema,
    pricing,
    paymentRequired,
    requiresAssetOwnership,
    assetType,
    fulfillmentMode: fulfillmentMode as "automated" | "human" | "hybrid",
    purchaseReadiness: value.purchaseReadiness as "payer_dns" | null,
    capacity: { ...capacity, maxOpenOrders: capacity.maxOpenOrders as number },
    deadlines,
    assetAction,
  };
  const actualHash = canonicalHash({
    schemaVersion: 1,
    serviceSlug,
    serviceVersion,
    skillId,
    contract,
  });
  if (actualHash !== expectedHash) throw new Error("skill contract hash mismatch");
  return contract;
}

function parseSkill(
  raw: unknown,
  serviceSlug: string,
  serviceVersion: string,
): PublishedSkillContract {
  const value = closed(raw, [
    "skillId", "skillContractHash", "acceptingNewOrders", "presentation", "contract",
  ], "published skill");
  const skillId = normalizedId(value.skillId, "skill id", 96);
  const skillContractHash = hash(value.skillContractHash, "skill contract hash");
  const presentation = closed(value.presentation, [
    "name", "description", "examples", "tags", "documentationUrl",
  ], "skill presentation");
  const documentationUrl = new URL(text(
    presentation.documentationUrl,
    "skill documentation URL",
    2_048,
  ));
  if (
    documentationUrl.protocol !== "https:" ||
    documentationUrl.username || documentationUrl.password || documentationUrl.hash
  ) throw new Error("skill documentation URL is invalid");
  return {
    ...value,
    skillId,
    skillContractHash,
    acceptingNewOrders: booleanValue(
      value.acceptingNewOrders,
      "skill acceptingNewOrders",
    ),
    presentation: {
      ...presentation,
      name: text(presentation.name, "skill name", 160),
      description: multilineText(presentation.description, "skill description", 32_000),
      examples: stringArray(presentation.examples, "skill examples", 32),
      tags: stringArray(presentation.tags, "skill tags", 64),
      documentationUrl: documentationUrl.toString(),
    },
    contract: parseContract(
      value.contract,
      serviceSlug,
      serviceVersion,
      skillId,
      skillContractHash,
    ),
  };
}

const SUPPLEMENTARY_SKILL_LIMIT = 128;
const FILE_INPUT_KEYS = ["field", "mediaTypes", "maxBytes", "uploadUrl"] as const;
const FILE_INPUT_LIMIT = 4;
const FILE_INPUT_MEDIA_TYPE_LIMIT = 16;
const FILE_INPUT_MAX_BYTES = 104_857_600; // 100 MB
const FILE_INPUT_FIELD = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
// An RFC 6838 type/subtype in lowercase, without parameters or wildcards.
const FILE_INPUT_MEDIA_TYPE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;

// A free skill's file-input declaration: 1 to 4 closed entries with distinct
// fields, each naming the media types and size its upload route accepts and an
// upload address on the card's own origin. Any defect voids the whole
// declaration; the caller then leaves it out and keeps the skill.
function parseFileInputs(value: unknown, cardOrigin: string): FreeSkillFileInput[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > FILE_INPUT_LIMIT) {
    throw new Error("file inputs are invalid");
  }
  const fields = new Set<string>();
  return value.map((raw) => {
    const entry = record(raw, "file input");
    if (
      Object.keys(entry).length !== FILE_INPUT_KEYS.length ||
      FILE_INPUT_KEYS.some((key) => !Object.hasOwn(entry, key))
    ) throw new Error("file input fields are invalid");
    const { field, mediaTypes, maxBytes } = entry;
    if (typeof field !== "string" || !FILE_INPUT_FIELD.test(field) || fields.has(field)) {
      throw new Error("file input field is invalid");
    }
    fields.add(field);
    if (
      !Array.isArray(mediaTypes) || mediaTypes.length < 1 ||
      mediaTypes.length > FILE_INPUT_MEDIA_TYPE_LIMIT ||
      mediaTypes.some((item) => typeof item !== "string" || !FILE_INPUT_MEDIA_TYPE.test(item))
    ) throw new Error("file input media types are invalid");
    if (
      !Number.isSafeInteger(maxBytes) || (maxBytes as number) < 1 ||
      (maxBytes as number) > FILE_INPUT_MAX_BYTES
    ) throw new Error("file input size limit is invalid");
    // An empty fragment parses to an empty hash and would be kept with its
    // "#": refuse the character itself.
    if (typeof entry.uploadUrl !== "string" || entry.uploadUrl.includes("#")) {
      throw new Error("file upload URL is invalid");
    }
    return {
      field,
      mediaTypes: [...mediaTypes] as string[],
      maxBytes: maxBytes as number,
      uploadUrl: sameOriginUrl(entry.uploadUrl, "file upload URL", cardOrigin),
    };
  });
}

// The card's other skills, for display: those its A2A skill list presents
// that are not registered listings. Lenient by design: a malformed entry is
// left out and never fails the card, because none of it binds commerce.
// An open free skill may also declare file inputs (`fileInputs` in its Daski
// v1 metadata); a malformed declaration is left out and the skill is kept.
export function parseSupplementarySkills(
  card: Record<string, unknown>,
  serviceExtension: Record<string, unknown>,
  registered: ReadonlySet<string>,
  cardOrigin: string,
): SupplementarySkillPresentation[] {
  const a2aSkills = Array.isArray(card.skills) ? card.skills : [];
  const daski = serviceExtension.skills && typeof serviceExtension.skills === "object" &&
    !Array.isArray(serviceExtension.skills)
    ? serviceExtension.skills as Record<string, unknown>
    : {};
  const found: SupplementarySkillPresentation[] = [];
  const seen = new Set<string>();
  for (const raw of a2aSkills.slice(0, SUPPLEMENTARY_SKILL_LIMIT)) {
    try {
      const value = record(raw, "A2A skill");
      const skillId = normalizedId(value.id, "skill id", 96);
      if (registered.has(skillId) || seen.has(skillId)) continue;
      const meta = Object.hasOwn(daski, skillId) &&
        daski[skillId] && typeof daski[skillId] === "object" && !Array.isArray(daski[skillId])
        ? daski[skillId] as Record<string, unknown>
        : {};
      const entry: SupplementarySkillPresentation = {
        skillId,
        name: text(value.name, "skill name", 160),
        description: multilineText(value.description, "skill description", 32_000),
        tags: value.tags === undefined ? [] : stringArray(value.tags, "skill tags", 64),
        documentationUrl: value.documentationUrl === undefined
          ? null
          : httpsUrl(value.documentationUrl, "skill documentation URL"),
        access: typeof meta.access === "string" && /^[a-z0-9-]{1,64}$/.test(meta.access)
          ? meta.access
          : null,
        paymentRequired: typeof meta.paymentRequired === "boolean" ? meta.paymentRequired : null,
        assetType: typeof meta.assetType === "string" && /^[a-z0-9][a-z0-9-]{0,127}$/.test(meta.assetType)
          ? meta.assetType
          : null,
      };
      // Only when declared: an entry without the key hashes as it always has.
      if (
        entry.access === "open-free-a2a" && entry.paymentRequired === false &&
        meta.fileInputs !== undefined
      ) {
        try {
          entry.fileInputs = parseFileInputs(meta.fileInputs, cardOrigin);
        } catch {
          // A malformed declaration is left out; the skill is still listed.
        }
      }
      canonicalHash(entry); // The stored card is hashed: drop what cannot be.
      seen.add(skillId);
      found.push(entry);
    } catch {
      continue;
    }
  }
  return found;
}

export function parseProviderServiceCard(
  raw: unknown,
  expected: {
    providerAgentId: string;
    serviceId: Hex;
    serviceSlug: string;
    serviceVersion: string;
    agentCardUrl: string;
  },
): ProviderServiceCard {
  const card = record(raw, "provider AgentCard");
  const extensions = record(card.extensions, "provider AgentCard extensions");
  const serviceExtension = record(
    extensions[DASKI_SERVICE_EXTENSION_URI],
    "Daski v1 extension",
  );
  const rawLegal = closed(serviceExtension.legal, [
    "marketplaceTermsUrl", "marketplacePrivacyUrl", "providerLegalName",
    "providerTermsUrl", "providerPrivacyUrl",
  ], "service legal metadata");
  const legal = {
    ...rawLegal,
    marketplaceTermsUrl: httpsUrl(rawLegal.marketplaceTermsUrl, "marketplace terms URL"),
    marketplacePrivacyUrl: httpsUrl(rawLegal.marketplacePrivacyUrl, "marketplace privacy URL"),
    providerLegalName: text(rawLegal.providerLegalName, "provider legal name", 512),
    providerTermsUrl: httpsUrl(rawLegal.providerTermsUrl, "provider terms URL"),
    providerPrivacyUrl: httpsUrl(rawLegal.providerPrivacyUrl, "provider privacy URL"),
  };
  const extension = closed(extensions[DASKI_CONTRACT_EXTENSION_URI], [
    "schemaVersion", "providerAgentId", "service", "standardRail",
    "skillContractSetHash", "skills",
  ], "Daski v2 extension");
  if (extension.schemaVersion !== 1) throw new Error("Daski v2 schema version is unsupported");
  const providerAgentId = text(extension.providerAgentId, "provider agent id", 78);
  const service = closed(extension.service, [
    "serviceId", "slug", "version", "categoryFamily", "serviceType",
    "jurisdictions", "lifecycle", "turnaroundEstimate", "acceptingNewOrders",
  ], "service contract");
  const slug = normalizedId(service.slug, "service slug", 64);
  const version = text(service.version, "service version", 32);
  const serviceId = service.serviceId === null
    ? null
    : hash(service.serviceId, "service id");
  if (
    providerAgentId !== expected.providerAgentId ||
    slug !== expected.serviceSlug ||
    version !== expected.serviceVersion ||
    serviceId !== expected.serviceId
  ) throw new Error("provider AgentCard does not match registration intent");
  const cardOrigin = new URL(expected.agentCardUrl).origin;
  const standardRail = closed(extension.standardRail, [
    "origin", "providerAudience", "quoteUrl", "dispatchUrl",
    "dispatchStatusUrl", "lifecycleUrl", "assetQueryUrl", "assetActionUrl",
  ], "standard rail endpoints");
  const origin = new URL(text(standardRail.origin, "provider origin", 2_048));
  if (
    origin.protocol !== "https:" || origin.origin !== cardOrigin ||
    origin.username || origin.password || origin.pathname !== "/" ||
    origin.search || origin.hash
  ) throw new Error("provider origin does not match AgentCard");
  if (!Array.isArray(extension.skills) || extension.skills.length > 128) {
    throw new Error("provider skills are invalid");
  }
  const skills = extension.skills.map((skill) => parseSkill(skill, slug, version));
  if (
    skills.length === 0 ||
    new Set(skills.map((skill) => skill.skillId)).size !== skills.length
  ) throw new Error("provider skill ids must be non-empty and unique");
  const skillContractSetHash = hash(
    extension.skillContractSetHash,
    "skill contract set hash",
  );
  const sortedSkillContracts = skills
    .map((skill) => ({
      skillId: skill.skillId,
      skillContractHash: skill.skillContractHash,
    }))
    .sort((left, right) => left.skillId.localeCompare(right.skillId));
  if (canonicalHash(sortedSkillContracts) !== skillContractSetHash) {
    throw new Error("skill contract set hash mismatch");
  }
  const serviceContractHash = canonicalHash({
    ...Object.fromEntries(Object.entries(extension).filter(([key]) =>
      !["schemaVersion", "providerAgentId", "service", "standardRail", "skillContractSetHash", "skills"].includes(key))),
    schemaVersion: 1,
    providerAgentId,
    service: {
      ...Object.fromEntries(Object.entries(service).filter(([key]) => key !== "turnaroundEstimate")),
      serviceId,
      slug,
      version,
      categoryFamily: normalizedId(service.categoryFamily, "category family", 128),
      serviceType: normalizedId(service.serviceType, "service type", 128),
      jurisdictions: stringArray(service.jurisdictions, "jurisdictions", 64),
      lifecycle: normalizedId(service.lifecycle, "service lifecycle", 128),
      acceptingNewOrders: booleanValue(
        service.acceptingNewOrders,
        "service acceptingNewOrders",
      ),
    },
    standardRail: {
      ...standardRail,
      origin: origin.origin,
      providerAudience: sameOriginUrl(
        standardRail.providerAudience,
        "provider audience",
        cardOrigin,
      ),
      quoteUrl: sameOriginUrl(standardRail.quoteUrl, "quote URL", cardOrigin),
      dispatchUrl: sameOriginUrl(standardRail.dispatchUrl, "dispatch URL", cardOrigin),
      dispatchStatusUrl: sameOriginUrl(
        standardRail.dispatchStatusUrl,
        "dispatch status URL",
        cardOrigin,
      ),
      lifecycleUrl: sameOriginUrl(standardRail.lifecycleUrl, "lifecycle URL", cardOrigin),
      assetQueryUrl: sameOriginUrl(standardRail.assetQueryUrl, "asset query URL", cardOrigin),
      assetActionUrl: sameOriginUrl(standardRail.assetActionUrl, "asset action URL", cardOrigin),
    },
    legal,
    skillContractSetHash,
  });
  const listing = parseListingPresentation(serviceExtension.listing);
  return {
    name: text(card.name, "service name", 160),
    description: multilineText(card.description, "service description", 32_000),
    providerAgentId,
    service: {
      ...service,
      serviceId,
      slug,
      version,
      categoryFamily: normalizedId(service.categoryFamily, "category family", 128),
      serviceType: normalizedId(service.serviceType, "service type", 128),
      jurisdictions: stringArray(service.jurisdictions, "jurisdictions", 64),
      lifecycle: normalizedId(service.lifecycle, "service lifecycle", 128),
      turnaroundEstimate: text(service.turnaroundEstimate, "turnaround estimate", 512),
      acceptingNewOrders: booleanValue(service.acceptingNewOrders, "service acceptingNewOrders"),
    },
    standardRail: {
      ...standardRail,
      origin: origin.origin,
      providerAudience: sameOriginUrl(
        standardRail.providerAudience,
        "provider audience",
        cardOrigin,
      ),
      quoteUrl: sameOriginUrl(standardRail.quoteUrl, "quote URL", cardOrigin),
      dispatchUrl: sameOriginUrl(standardRail.dispatchUrl, "dispatch URL", cardOrigin),
      dispatchStatusUrl: sameOriginUrl(
        standardRail.dispatchStatusUrl,
        "dispatch status URL",
        cardOrigin,
      ),
      lifecycleUrl: sameOriginUrl(standardRail.lifecycleUrl, "lifecycle URL", cardOrigin),
      assetQueryUrl: sameOriginUrl(standardRail.assetQueryUrl, "asset query URL", cardOrigin),
      assetActionUrl: sameOriginUrl(standardRail.assetActionUrl, "asset action URL", cardOrigin),
    },
    legal,
    serviceContractHash,
    skillContractSetHash,
    skills,
    supplementarySkills: parseSupplementarySkills(
      card,
      serviceExtension,
      new Set(skills.map((skill) => skill.skillId)),
      cardOrigin,
    ),
    ...(listing ? { listing } : {}),
  };
}
