import { describe, expect, it } from "vitest";
import { canonicalHash } from "../src/standardRail/canonical.js";
import {
  parseProviderServiceCard,
} from "../src/serviceRegistration/card.js";
import {
  listingReuseScopeHash,
} from "../src/serviceRegistration/preparation.js";

const serviceId = `0x${"1".repeat(64)}` as const;

function card(overrides: {
  paymentRequired?: boolean;
  categoryFamily?: string;
  assetAction?: Record<string, unknown> | null;
  requiresAssetOwnership?: boolean;
  maxOpenOrders?: number;
} = {}) {
  const contract = {
    inputSchema: {
      type: "object",
      properties: { destination: { type: "string" } },
      required: ["destination"],
      additionalProperties: false,
    },
    resultSchema: {
      type: "object",
      properties: { accepted: { type: "boolean" } },
      required: ["accepted"],
      additionalProperties: false,
    },
    pricing: {
      USDC: {
        type: "one-time",
        fixed_amount: overrides.paymentRequired === false ? "0" : "1250000",
      },
    },
    paymentRequired: overrides.paymentRequired ?? true,
    requiresAssetOwnership: overrides.requiresAssetOwnership ?? false,
    assetType: overrides.requiresAssetOwnership ? "orbital-slot" : null,
    fulfillmentMode: "hybrid", purchaseReadiness: null,
    capacity: { maxOpenOrders: overrides.maxOpenOrders ?? 17 },
    deadlines: { dispatchSeconds: 300 },
    assetAction: overrides.assetAction ?? null,
  };
  const skillContractHash = canonicalHash({
    schemaVersion: 1,
    serviceSlug: "orbital-logistics",
    serviceVersion: "1",
    skillId: "reserve-orbit",
    contract,
  });
  const skillContractSetHash = canonicalHash([{
    skillId: "reserve-orbit",
    skillContractHash,
  }]);
  return {
    name: "Orbital Logistics",
    description: "A deliberately novel provider category.",
    extensions: {
      "https://daski.io/a2a/v1": {
        legal: {
          marketplaceTermsUrl: "https://daski.example/terms",
          marketplacePrivacyUrl: "https://daski.example/privacy",
          providerLegalName: "Orbital Logistics LLC",
          providerTermsUrl: "https://provider.example/terms",
          providerPrivacyUrl: "https://provider.example/privacy",
        },
      },
      "https://daski.io/a2a/v2": {
        schemaVersion: 1,
        providerAgentId: "42",
        service: {
          serviceId,
          slug: "orbital-logistics",
          version: "1",
          categoryFamily: overrides.categoryFamily ?? "space-operations",
          serviceType: "orbit-reservation",
          jurisdictions: ["LEO"],
          lifecycle: "asset-lifecycle",
          turnaroundEstimate: "1 day",
          acceptingNewOrders: true,
        },
        standardRail: {
          origin: "https://provider.example",
          providerAudience: "https://provider.example/",
          quoteUrl: "https://provider.example/standard-rail/quote",
          dispatchUrl: "https://provider.example/standard-rail/dispatch",
          dispatchStatusUrl: "https://provider.example/standard-rail/dispatch/status",
          lifecycleUrl: "https://provider.example/standard-rail/lifecycle",
          assetQueryUrl: "https://provider.example/standard-rail/assets/query",
          assetActionUrl: "https://provider.example/standard-rail/assets/action",
        },
        skillContractSetHash,
        skills: [{
          skillId: "reserve-orbit",
          skillContractHash,
          acceptingNewOrders: true,
          presentation: {
            name: "Reserve orbit",
            description: "Reserve an orbital slot.",
            examples: ["Reserve LEO-17"],
            tags: ["space"],
            documentationUrl: "https://provider.example/skills/reserve-orbit.md",
          },
          contract,
        }],
      },
    },
  };
}

const expected = {
  providerAgentId: "42",
  serviceId,
  serviceSlug: "orbital-logistics",
  serviceVersion: "1",
  agentCardUrl: "https://provider.example/agent-cards/orbital-logistics.json",
};

describe("provider service-card admission", () => {
  it("admits arbitrary bounded taxonomy and derives paid status from USDC pricing", () => {
    const parsed = parseProviderServiceCard(card(), expected);
    expect(parsed.service.categoryFamily).toBe("space-operations");
    expect(parsed.skills[0]?.contract.paymentRequired).toBe(true);
  });

  it("rejects a duplicate payment flag that contradicts pricing", () => {
    const raw = card({ paymentRequired: false });
    const extension = raw.extensions["https://daski.io/a2a/v2"];
    extension.skills[0]!.contract.pricing.USDC.fixed_amount = "100";
    expect(() => parseProviderServiceCard(raw, expected))
      .toThrow("paymentRequired does not match");
  });

  it("rejects a fixed amount combined with another amount mechanism", () => {
    const raw = card({ paymentRequired: false });
    const pricing = raw.extensions["https://daski.io/a2a/v2"]
      .skills[0]!.contract.pricing.USDC as Record<string, unknown>;
    pricing.min_amount = "1";
    expect(() => parseProviderServiceCard(raw, expected))
      .toThrow(
        "fixed_amount cannot be combined with another amount mechanism",
      );
  });

  it("fails closed on unclassified action fields", () => {
    const raw = card({
      requiresAssetOwnership: true,
      assetAction: {
        ownershipPolicy: "owner-only",
        effect: "mutate",
        replayPolicy: "stable-result",
        retentionSeconds: 3600,
        silentlyUnsafe: true,
      },
    });
    expect(() => parseProviderServiceCard(raw, expected))
      .toThrow("asset action fields are invalid");
  });

  it("refreshes presentation without changing the signed service contract", () => {
    const first = parseProviderServiceCard(card(), expected);
    const refreshed = card();
    refreshed.name = "Orbital Logistics — Updated";
    refreshed.description = "New presentation copy.";
    refreshed.extensions["https://daski.io/a2a/v2"].service.turnaroundEstimate =
      "two orbits";

    expect(parseProviderServiceCard(refreshed, expected).serviceContractHash)
      .toBe(first.serviceContractHash);
  });

  it("changes the signed service contract when legal terms change", () => {
    const first = parseProviderServiceCard(card(), expected);
    const changed = card();
    changed.extensions["https://daski.io/a2a/v1"].legal.providerTermsUrl =
      "https://provider.example/revised-terms";
    expect(parseProviderServiceCard(changed, expected).serviceContractHash)
      .not.toBe(first.serviceContractHash);
  });

  it("lets individual skill hashes decide reuse when only one skill changes", () => {
    const first = parseProviderServiceCard(card(), expected);
    const oneSkillChanged = parseProviderServiceCard(
      card({ maxOpenOrders: 18 }),
      expected,
    );
    expect(oneSkillChanged.serviceContractHash).not.toBe(first.serviceContractHash);
    expect(listingReuseScopeHash(oneSkillChanged))
      .toBe(listingReuseScopeHash(first));
  });
});

it("retains unknown contract fields in the contract identity while accepting them", () => {
  const raw = card();
  const ext = raw.extensions["https://daski.io/a2a/v2"];
  const skill = ext.skills[0]!;
  const previous = skill.skillContractHash;
  Object.assign(skill.contract, { futureOption: { enabled: true } });
  skill.skillContractHash = canonicalHash({
    schemaVersion: 1, serviceSlug: "orbital-logistics", serviceVersion: "1",
    skillId: skill.skillId, contract: skill.contract,
  });
  ext.skillContractSetHash = canonicalHash([{ skillId: skill.skillId, skillContractHash: skill.skillContractHash }]);
  expect(parseProviderServiceCard(raw, expected).skills[0]!.skillContractHash).not.toBe(previous);
});

describe("supplementary skill presentations", () => {
  function withOtherSkills(a2aSkills: unknown, v1Skills: unknown) {
    const raw = card() as ReturnType<typeof card> & { skills?: unknown };
    raw.skills = a2aSkills;
    Object.assign(raw.extensions["https://daski.io/a2a/v1"], { skills: v1Skills });
    return raw;
  }

  it("keeps the card's unregistered skills for display, outside the contract", () => {
    const plain = parseProviderServiceCard(card(), expected);
    const parsed = parseProviderServiceCard(withOtherSkills([
      { id: "reserve-orbit", name: "Reserve orbit", description: "Registered." },
      {
        id: "get-orbit",
        name: "Get Orbit",
        description: "Read a reserved orbit.\nOwner only.",
        tags: ["free"],
        documentationUrl: "https://provider.example/skills/get-orbit.md",
      },
      { id: "get-pricing", name: "Get Pricing", description: "Free price list." },
    ], {
      "get-orbit": { access: "gateway-managed-wallet", paymentRequired: false, assetType: "orbital-slot" },
      "get-pricing": { access: "open-free-a2a", paymentRequired: false, assetType: null },
    }), expected);

    expect(parsed.supplementarySkills).toEqual([
      {
        skillId: "get-orbit",
        name: "Get Orbit",
        description: "Read a reserved orbit.\nOwner only.",
        tags: ["free"],
        documentationUrl: "https://provider.example/skills/get-orbit.md",
        access: "gateway-managed-wallet",
        paymentRequired: false,
        assetType: "orbital-slot",
      },
      {
        skillId: "get-pricing",
        name: "Get Pricing",
        description: "Free price list.",
        tags: [],
        documentationUrl: null,
        access: "open-free-a2a",
        paymentRequired: false,
        assetType: null,
      },
    ]);
    expect(parsed.serviceContractHash).toBe(plain.serviceContractHash);
    expect(parsed.skillContractSetHash).toBe(plain.skillContractSetHash);
    expect(listingReuseScopeHash(parsed)).toBe(listingReuseScopeHash(plain));
  });

  it("leaves out malformed entries without failing the card", () => {
    const parsed = parseProviderServiceCard(withOtherSkills([
      null,
      "get-orbit",
      { id: "Bad Id", name: "x", description: "x" },
      { id: "no-name", description: "x" },
      { id: "bad-docs", name: "Docs", description: "x", documentationUrl: "http://insecure.example/" },
      { id: "control", name: "Bad\u0001", description: "x" },
      { id: "lone", name: "Lone", description: "\ud800" },
      { id: "kept", name: "Kept", description: "Fine." },
      { id: "kept", name: "Duplicate", description: "Ignored." },
    ], "not-an-object"), expected);

    expect(parsed.supplementarySkills).toEqual([{
      skillId: "kept", name: "Kept", description: "Fine.", tags: [],
      documentationUrl: null, access: null, paymentRequired: null, assetType: null,
    }]);
    expect(() => canonicalHash(parsed)).not.toThrow();
  });

  it("is empty when the card has no A2A skill list", () => {
    expect(parseProviderServiceCard(card(), expected).supplementarySkills).toEqual([]);
  });

  // The stored card is hashed. This value is the hash of this card as stored
  // before free skills could declare file inputs: a card that declares none
  // must keep it byte for byte, so no refresh rewrites an existing card.
  it("keeps the stored-card hash of a card that declares no file inputs", () => {
    const parsed = parseProviderServiceCard(withOtherSkills([
      { id: "get-orbit", name: "Get Orbit", description: "Read a reserved orbit." },
      { id: "get-pricing", name: "Get Pricing", description: "Free price list." },
    ], {
      "get-orbit": { access: "gateway-managed-wallet", paymentRequired: false, assetType: "orbital-slot" },
      "get-pricing": { access: "open-free-a2a", paymentRequired: false, assetType: null },
    }), expected);

    expect(parsed.supplementarySkills).toHaveLength(2);
    for (const entry of parsed.supplementarySkills!) {
      expect(Object.hasOwn(entry, "fileInputs")).toBe(false);
    }
    expect(canonicalHash(parsed)).toBe("0xbacd074d593355b4c6928b621f5d0f528ca1c41589b64e687d2be343f2ca4121");
  });
});

describe("free skill file inputs", () => {
  const LOGO = {
    field: "logoUrl",
    mediaTypes: ["image/png", "image/jpeg", "image/svg+xml"],
    maxBytes: 20_971_520,
    uploadUrl: "https://provider.example/files/orbital-logistics/preview-orbit/logoUrl",
  };
  const PREVIEW = {
    skillId: "preview-orbit",
    name: "Preview Orbit",
    description: "Free orbit preview.",
    tags: [],
    documentationUrl: null,
    access: "open-free-a2a",
    paymentRequired: false,
    assetType: null,
  };

  // A card whose only other skill is preview-orbit, with the given Daski v1
  // metadata; `fileInputs` is set only when one is given.
  function parsedWith(
    fileInputs: unknown,
    meta: Record<string, unknown> = { access: "open-free-a2a", paymentRequired: false, assetType: null },
  ) {
    const raw = card() as ReturnType<typeof card> & { skills?: unknown };
    raw.skills = [{ id: "preview-orbit", name: "Preview Orbit", description: "Free orbit preview." }];
    Object.assign(raw.extensions["https://daski.io/a2a/v1"], {
      skills: { "preview-orbit": fileInputs === undefined ? meta : { ...meta, fileInputs } },
    });
    return parseProviderServiceCard(raw, expected);
  }

  it("keeps a free skill's declaration, outside the contract", () => {
    const proof = {
      field: "proof_File2",
      mediaTypes: ["application/pdf"],
      maxBytes: 1,
      uploadUrl: "https://provider.example/files/proof?kind=pdf",
    };
    const plain = parseProviderServiceCard(card(), expected);
    const parsed = parsedWith([LOGO, proof]);

    expect(parsed.supplementarySkills).toStrictEqual([{ ...PREVIEW, fileInputs: [LOGO, proof] }]);
    expect(parsed.serviceContractHash).toBe(plain.serviceContractHash);
    expect(parsed.skillContractSetHash).toBe(plain.skillContractSetHash);
    expect(listingReuseScopeHash(parsed)).toBe(listingReuseScopeHash(plain));
    expect(() => canonicalHash(parsed)).not.toThrow();
  });

  it("accepts the declaration's limits and keeps upload addresses in normalized form", () => {
    const entries = [
      { ...LOGO, field: `a${"_".repeat(63)}` },
      { ...LOGO, field: "Z9", mediaTypes: Array.from({ length: 16 }, (_, index) => `image/x-type${index}`) },
      { ...LOGO, field: "b", maxBytes: 104_857_600 },
      { ...LOGO, field: "c", mediaTypes: ["application/vnd.example+json"], uploadUrl: "https://PROVIDER.example:443/files/c" },
    ];

    expect(parsedWith(entries).supplementarySkills![0]!.fileInputs).toStrictEqual([
      entries[0], entries[1], entries[2],
      { ...entries[3], uploadUrl: "https://provider.example/files/c" },
    ]);
  });

  const { uploadUrl: _uploadUrl, ...withoutUploadUrl } = LOGO;
  it.each([
    ["an object instead of a list", LOGO],
    ["null", null],
    ["a string", "logoUrl"],
    ["an empty list", []],
    ["five entries", ["a", "b", "c", "d", "e"].map((field) => ({ ...LOGO, field }))],
    ["an entry that is not an object", [LOGO, "photoUrl"]],
    ["an entry that is a list", [[LOGO]]],
    ["a repeated field", [LOGO, { ...LOGO, mediaTypes: ["image/png"] }]],
    ["a field starting with a digit", [{ ...LOGO, field: "1logo" }]],
    ["a field starting with an underscore", [{ ...LOGO, field: "_logo" }]],
    ["a field with a hyphen", [{ ...LOGO, field: "logo-url" }]],
    ["a field of 65 characters", [{ ...LOGO, field: `a${"b".repeat(64)}` }]],
    ["an empty field", [{ ...LOGO, field: "" }]],
    ["a field that is not a string", [{ ...LOGO, field: 7 }]],
    ["a missing key", [withoutUploadUrl]],
    ["an unknown key", [{ ...LOGO, required: true }]],
    ["no media types", [{ ...LOGO, mediaTypes: [] }]],
    ["17 media types", [{ ...LOGO, mediaTypes: Array.from({ length: 17 }, (_, index) => `image/x${index}`) }]],
    ["an uppercase media type", [{ ...LOGO, mediaTypes: ["image/PNG"] }]],
    ["a media type with a parameter", [{ ...LOGO, mediaTypes: ["text/plain; charset=utf-8"] }]],
    ["a media type with a bare parameter", [{ ...LOGO, mediaTypes: ["text/plain;charset=utf-8"] }]],
    ["a media type without a subtype", [{ ...LOGO, mediaTypes: ["image"] }]],
    ["a wildcard media type", [{ ...LOGO, mediaTypes: ["image/*"] }]],
    ["media types that are not a list", [{ ...LOGO, mediaTypes: "image/png" }]],
    ["a media type that is not a string", [{ ...LOGO, mediaTypes: ["image/png", 42] }]],
    ["a size limit of zero", [{ ...LOGO, maxBytes: 0 }]],
    ["a negative size limit", [{ ...LOGO, maxBytes: -1 }]],
    ["a size limit above 100 MB", [{ ...LOGO, maxBytes: 104_857_601 }]],
    ["a fractional size limit", [{ ...LOGO, maxBytes: 1.5 }]],
    ["a size limit as a string", [{ ...LOGO, maxBytes: "1024" }]],
    ["an HTTP upload address", [{ ...LOGO, uploadUrl: "http://provider.example/files/logo" }]],
    ["an upload address on another host", [{ ...LOGO, uploadUrl: "https://other.example/files/logo" }]],
    ["an upload address on a subdomain", [{ ...LOGO, uploadUrl: "https://files.provider.example/files/logo" }]],
    ["an upload address on another port", [{ ...LOGO, uploadUrl: "https://provider.example:8443/files/logo" }]],
    ["an upload address with credentials", [{ ...LOGO, uploadUrl: "https://user:secret@provider.example/files/logo" }]],
    ["an upload address with a fragment", [{ ...LOGO, uploadUrl: "https://provider.example/files/logo#part" }]],
    ["an upload address with an empty fragment", [{ ...LOGO, uploadUrl: "https://provider.example/files/logo#" }]],
    ["a relative upload address", [{ ...LOGO, uploadUrl: "/files/logo" }]],
    ["an upload address that is not a string", [{ ...LOGO, uploadUrl: 1 }]],
    ["one valid and one invalid entry", [LOGO, { ...LOGO, field: "photoUrl", maxBytes: 0 }]],
  ])("leaves out a declaration with %s and keeps the skill", (_label, fileInputs) => {
    const [entry] = parsedWith(fileInputs).supplementarySkills!;
    expect(entry).toStrictEqual(PREVIEW);
    expect(Object.hasOwn(entry!, "fileInputs")).toBe(false);
  });

  it.each([
    ["an owner action", { access: "gateway-managed-wallet", paymentRequired: false, assetType: "orbital-slot" }],
    ["a paid skill", { access: "open-free-a2a", paymentRequired: true, assetType: null }],
    ["a skill without an access mode", { paymentRequired: false }],
  ])("reads no declaration on %s", (_label, meta) => {
    const [entry] = parsedWith([LOGO], meta).supplementarySkills!;
    expect(entry).toBeDefined();
    expect(Object.hasOwn(entry!, "fileInputs")).toBe(false);
  });
});

describe("service listing information", () => {
  const LISTING = {
    fulfilledBy: {
      name: "Orbital Works",
      websiteUrl: "https://works.example/",
      logoUrl: "https://provider.example/partner-logos/works.png",
    },
    priceTerm: { unit: "year", count: 1 },
    startingPrice: { currency: "USDC", amountAtomic: "4800000" },
    beforeYouBuy: { asksFor: ["The slot you want"], goodToKnow: ["A paid order can't be cancelled."] },
  };

  function parsedWith(listing: unknown) {
    const raw = card();
    Object.assign(raw.extensions["https://daski.io/a2a/v1"], { listing });
    return parseProviderServiceCard(raw, expected);
  }

  it("keeps a well-formed listing, outside every contract hash", () => {
    const plain = parseProviderServiceCard(card(), expected);
    const parsed = parsedWith(LISTING);
    expect(parsed.listing).toStrictEqual(LISTING);
    expect(parsed.serviceContractHash).toBe(plain.serviceContractHash);
    expect(parsed.skillContractSetHash).toBe(plain.skillContractSetHash);
    expect(listingReuseScopeHash(parsed)).toBe(listingReuseScopeHash(plain));
  });

  it("stores a card without a usable listing exactly as before", () => {
    const plain = canonicalHash(parseProviderServiceCard(card(), expected));
    for (const none of [
      undefined, null, "text", [], {}, { unknown: 1 },
      { startingPrice: { currency: "USDC", amountAtomic: "0" } },
      { fulfilledBy: { name: "" }, priceTerm: { unit: "week", count: 1 }, beforeYouBuy: { asksFor: [], goodToKnow: "x" } },
    ]) {
      const parsed = parsedWith(none);
      expect(Object.hasOwn(parsed, "listing"), JSON.stringify(none)).toBe(false);
      expect(canonicalHash(parsed)).toBe(plain);
    }
  });

  it("leaves out a malformed part and keeps the rest", () => {
    const { fulfilledBy, priceTerm, startingPrice, beforeYouBuy } = LISTING;
    for (const name of [undefined, 7, " ", "two\nlines", "x".repeat(81), "lone \ud800"]) {
      expect(parsedWith({ ...LISTING, fulfilledBy: { ...fulfilledBy, name } }).listing)
        .toStrictEqual({ priceTerm, startingPrice, beforeYouBuy });
    }
    for (const bad of ["http://works.example/", "https://u:p@works.example/", "https://works.example/#x", "javascript:alert(1)", null]) {
      expect(parsedWith({ fulfilledBy: { ...fulfilledBy, websiteUrl: bad, logoUrl: bad } }).listing)
        .toStrictEqual({ fulfilledBy: { name: "Orbital Works", websiteUrl: null, logoUrl: null } });
    }
    for (const count of [undefined, 0, -1, 1.5, "1", 121]) {
      expect(parsedWith({ ...LISTING, priceTerm: { unit: "year", count } }).listing)
        .toStrictEqual({ fulfilledBy, startingPrice, beforeYouBuy });
    }
    for (const bad of [
      "4800000", { currency: "USD", amountAtomic: "4800000" }, { amountAtomic: "4800000" }, { currency: "USDC" },
      ...["0", "-1", "4.8", "048", " 1", "", 4_800_000, "9".repeat(79)].map((amountAtomic) => ({ currency: "USDC", amountAtomic })),
    ]) {
      expect(parsedWith({ ...LISTING, startingPrice: bad }).listing, JSON.stringify(bad))
        .toStrictEqual({ fulfilledBy, priceTerm, beforeYouBuy });
    }
    // Only the two published fields are kept.
    expect(parsedWith({ startingPrice: { ...startingPrice, note: "x" } }).listing).toStrictEqual({ startingPrice });
    expect(parsedWith({
      beforeYouBuy: { asksFor: ["  Kept  ", "", 7, "x".repeat(301), "lone \udc00"], goodToKnow: Array(20).fill("Point") },
    }).listing).toStrictEqual({ beforeYouBuy: { asksFor: ["Kept"], goodToKnow: Array(12).fill("Point") } });
    expect(() => canonicalHash(parsedWith(LISTING))).not.toThrow();
  });
});
