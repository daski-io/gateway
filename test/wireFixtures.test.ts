import { orderStatusAdditionsSchema, PROVIDER_LIFECYCLE_HEADERS, salesTaxAddsUp } from "../src/standardRail/orderStatusView.js";
import { privateKeyToAccount } from "viem/accounts";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { mcpError, mcpJson } from "../src/mcp/util.js";
import { mcpSurfaceFixture } from "./helpers/mcpSurfaceFixture.js";
import { compactBazaarExtension } from "../src/standardRail/discovery.js";
import { canonicalHash } from "../src/standardRail/canonical.js";
import {
  CONFIRMATION_DIRECT_REQUEST_SHAPES, CONFIRMATION_REQUEST_SHAPES, CONFIRMATION_SUBMISSION_MODES, directConfirmationCall,
  sponsoredConfirmationPreparationResult, sponsoredConfirmationTypedData,
} from "../src/standardRail/confirmations.js";
import { encodeAbiParameters, parseAbiParameters } from "viem";
import { EAS_PROFILES, easDomainSeparator, type EasProfileId, type EasProfileObservation } from "../src/standardRail/easProfiles.js";
import { StandardRailError, standardRailPublicError } from "../src/standardRail/errors.js";
import { artifactNotAvailable, StandardRailService } from "../src/standardRail/service.js";
import { StandardRailCatalog } from "../src/standardRail/catalog.js";
import { compileClosedResponseSchema } from "../src/standardRail/schema.js";
import { COMMITTED_KEYS_ONLY } from "../src/standardRail/providerAuthority.js";
import { DELIVERABLES_PART_KEY } from "../src/standardRail/deliverables.js";
import { orderActionChallengeIssued } from "../src/standardRail/orderAuthorization.js";
import {
  orderBindingExtension, paymentIdentifierExtension, paymentRequired, paymentRequirements,
} from "../src/standardRail/payment.js";
import type { Config } from "../src/config.js";
import type { StandardListing, StandardOrderRecord } from "../src/standardRail/types.js";
import { signEnvelope } from "../src/standardRail/signing.js";
import { utf8Hash, walletChallenge, ZERO_HASH } from "../src/standardRail/walletAuthorization.js";
import {
  orderActionChallengeEnvelope,
  preparedPaymentChallengeResult,
  walletChallengeEnvelope,
} from "../src/standardRail/wireEnvelopes.js";

// Pair-contract fixtures. Every object below is produced by the SAME code the
// live gateway runs, with fixed inputs, so the committed JSON is the wire shape
// a buyer or provider must parse. Consumers vendor the files verbatim and run
// their parsers over them offline; the coordination repo fails PREP when a
// vendored copy differs. Nine of nine 2026-09-01 completions were two
// components disagreeing about one of these shapes, and on 2026-09-03 the
// published buyer CLI, which vendored nothing, could not read one result.
//
// Regenerate after an intentional shape change:
//   UPDATE_WIRE_FIXTURES=1 npx vitest run test/wireFixtures.test.ts
// then re-vendor into daski-test/test/fixtures/gateway-wire/,
// daski-provider/test/fixtures/gateway-wire/, and
// daski-buyer/test/fixtures/gateway-wire/ (the consumers index.json lists).

const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "wire-fixtures");
const update = process.env.UPDATE_WIRE_FIXTURES === "1";

const hash = (byte: string): Hex => `0x${byte.repeat(64)}` as Hex;
const address = (byte: string): Hex => `0x${byte.repeat(40)}` as Hex;
const CHAIN_ID = 84_532;
const PUBLIC_URL = "https://sandbox-gateway.daski.io";
const PROVIDER_AUDIENCE = "https://sandbox-provider.example";
const ISSUED_AT = 1_756_769_000;
const ORDER_ID = "ord_00000000-0000-4000-8000-000000000001";
const INTENT_ID = "int_00000000-0000-4000-8000-000000000002";
const PROVIDER_TASK_ID = "task-00000000-0000-4000-8000-000000000003";
const ORDER_HANDLE = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const CORRELATION_ID = "00000000-0000-4000-8000-00000000c0de";
// Hardhat's first well-known development key: a public test vector, never a
// production signer. Deterministic ECDSA makes the grant signature stable.
const FIXTURE_SIGNER_KEY: Hex =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

function mcpResultFixture() {
  const paymentRequired = {
    x402Version: 2,
    resource: { url: `${PUBLIC_URL}/outcomes/8327/register-domain`, mimeType: "application/json" },
    accepts: [],
    extensions: { "payment-identifier": paymentIdentifierExtension(INTENT_ID) },
  };
  return {
    // Ordinary results carry the payload in structuredContent AND as the same
    // serialized JSON in the text block (MCP 2025-06-18 SHOULD). The one-line
    // text summary of 2026-09-01 blinded every text-only reader; restored
    // 2026-09-03.
    success: mcpJson({ orderHandle: ORDER_HANDLE, state: "FULFILLED" }),
    // Errors carry the payload in both places too.
    error: mcpError({
      code: "WALLET_ACCESS_DENIED",
      message: "Wallet authorization rejected",
      retryable: false,
    }),
    // The purchase challenge additionally mirrors the JSON in _meta so stock
    // x402 clients can read it.
    paymentRequired: {
      ...mcpJson(paymentRequired, { "x402/payment-required": paymentRequired }),
      isError: true,
    },
  };
}

function preparedPaymentChallengeFixture() {
  // accepts[0] carries exactly the fields paymentRequirementsFor emits.
  const paymentRequired = {
    x402Version: 2,
    resource: { url: `${PUBLIC_URL}/outcomes/8327/register-domain`, mimeType: "application/json" },
    accepts: [{
      scheme: "exact",
      network: "eip155:84532",
      asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      amount: "5990000",
      payTo: address("2"),
      maxTimeoutSeconds: 300,
      extra: { assetTransferMethod: "eip3009", name: "USDC", version: "2" },
    }],
    extensions: paymentRequiredExtensionsFixture(),
  };
  // The prepare tool's body nests the challenge beside its preflight, and the
  // challenge is mirrored into _meta where the unpaid buy call also puts it.
  return preparedPaymentChallengeResult({
    orderHandle: ORDER_HANDLE,
    paymentRequired,
    preflight: {
      payer: address("a"),
      network: "eip155:84532",
      usdcBalance: "20000000",
      sufficient: true,
      payerAllowed: true,
      intentId: INTENT_ID,
      approvalSummary:
        "Buy register-domain from Example Provider LLC for 5.99 USDC (Base Sepolia). " +
        "Challenge expires in 300s.",
    },
  });
}

function paymentRequiredExtensionsFixture() {
  const deal = {
    listingManifestHash: hash("1"),
    providerOfferHash: hash("2"),
    quoteHash: hash("3"),
    canonicalRequestHash: hash("4"),
    orderNonce: hash("5"),
    expiresAt: ISSUED_AT + 300,
  };
  return {
    "payment-identifier": paymentIdentifierExtension(INTENT_ID),
    bazaar: compactBazaarExtension({ publicUrl: PUBLIC_URL }, {
      requestSchema: { type: "object", properties: { domainName: { type: "string", const: "example.test" } }, required: ["domainName"], additionalProperties: false },
    }),
    "daski-order-binding": {
      "recipe-bound-v2": orderBindingExtension({ bindingProfile: "recipe-bound-v2", ...deal }),
    },
  };
}

// The sign-ready challenge: what a buyer that supplied payerAddress receives.
// The payer is the public Hardhat key above, so consumers can sign it offline;
// the challenge is issued at ISSUED_AT and the order expires 300 s later.
function paymentRequiredSignReadyFixture() {
  const config = {
    chainId: CHAIN_ID,
    x402Network: "eip155:84532",
    publicUrl: PUBLIC_URL,
    usdc: { name: "USDC", version: "2" },
  } as unknown as Config;
  const outcomeId = "register-domain";
  const listing = {
    commitment: { payload: {
      canonicalToken: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      outcomeId,
      absoluteResourceUri: `${PUBLIC_URL}/outcomes/8327/${outcomeId}`,
      bindingProfile: "recipe-bound-v2",
      commissionBps: 500,
    } },
    manifest: { payload: { splitterAddress: address("2") } },
    offer: { payload: { skillId: outcomeId } },
    terms: { providerLegalName: "Example Provider LLC", marketplaceTermsUrl: "https://daski.io/terms" },
  } as unknown as StandardListing;
  const extensions = paymentRequiredExtensionsFixture();
  const order = {
    listingManifestHash: hash("1"),
    providerOfferHash: hash("2"),
    quoteHash: hash("3"),
    canonicalRequestHash: hash("4"),
    orderNonce: hash("5"),
    intentId: INTENT_ID,
    expiresAt: new Date((ISSUED_AT + 300) * 1_000),
    listing: { bazaarDeclaration: extensions.bazaar },
  } as unknown as StandardOrderRecord;
  return paymentRequired({
    config,
    listing,
    order,
    requirements: paymentRequirements(config, listing, "5990000", 300),
    railProfileHash: hash("9"),
    payerAddress: privateKeyToAccount(FIXTURE_SIGNER_KEY).address,
    nowSeconds: ISSUED_AT,
  });
}

function walletChallengeFixture() {
  const request = { limit: 25, cursor: null };
  const message = {
    payer: address("a"),
    providerAgentId: "0",
    serviceId: ZERO_HASH,
    providerControlProfileHash: ZERO_HASH,
    servicingAdmissionHash: ZERO_HASH,
    actionCatalogHash: ZERO_HASH,
    actionCatalogSchemaHash: ZERO_HASH,
    actionDefinitionHash: ZERO_HASH,
    actionCatalogEpoch: 0,
    actionHash: utf8Hash("list-orders"),
    methodHash: utf8Hash("POST"),
    absoluteResourceUriHash: utf8Hash(`${PUBLIC_URL}/wallet/orders`),
    requestHash: canonicalHash(request),
    audienceHash: utf8Hash(PUBLIC_URL),
    nonce: hash("6"),
    issuedAt: ISSUED_AT,
    validBefore: ISSUED_AT + 300,
  };
  // HTTP /wallet/* routes and the wallet MCP tools return this very object.
  return walletChallengeEnvelope(walletChallenge(message, CHAIN_ID));
}

function orderActionChallengeFixture() {
  const challenge = {
    orderId: ORDER_ID,
    action: "status" as const,
    method: "POST" as const,
    absoluteResourceUri: `${PUBLIC_URL}/orders/${ORDER_HANDLE}/actions/status`,
    requestHash: canonicalHash({}),
    nonce: hash("7"),
    issuedAt: ISSUED_AT,
    validBefore: ISSUED_AT + 300,
  };
  return orderActionChallengeEnvelope(orderActionChallengeIssued({
    challenge,
    chainId: CHAIN_ID,
    gatewayAudience: PUBLIC_URL,
  }));
}

function standardRailErrorFixture() {
  const http = (error: StandardRailError) => ({ error: standardRailPublicError(error, PUBLIC_URL) });
  return {
    // No serverTime: a plain lifecycle refusal (completion 1 required it).
    walletAuthorizationInvalid: http(new StandardRailError("WALLET_AUTHORIZATION_INVALID", {
      correlationId: CORRELATION_ID,
    })),
    // serverTime present: timing-related refusals carry it.
    authorizationWindow: http(new StandardRailError("AUTHORIZATION_WINDOW", {
      serverTime: ISSUED_AT,
      correlationId: CORRELATION_ID,
    })),
    // An artifact read on an order with no artifact (service.ts
    // artifactNotAvailable). deliveryState says where its delivery stands:
    // an order that ended without a result, one still on its way, and one
    // waiting for the payer's input.
    artifactNotAvailable: http(artifactNotAvailable("PROVIDER_FAILED", { correlationId: CORRELATION_ID })),
    artifactStillBeingDelivered: http(artifactNotAvailable("DISPATCHED", { correlationId: CORRELATION_ID })),
    artifactAwaitingInput: http(artifactNotAvailable("INPUT_REQUIRED", { correlationId: CORRELATION_ID })),
    // The provider's named lifecycle refusals (lifecycleRefusal.ts). The
    // unavailable answer is shown for a signed action: a read capability
    // retries with requiresNewSignature false.
    orderActionUnsupported: http(new StandardRailError("ORDER_ACTION_UNSUPPORTED", {
      correlationId: CORRELATION_ID,
    })),
    orderActionConflict: http(new StandardRailError("ORDER_ACTION_CONFLICT", {
      correlationId: CORRELATION_ID,
    })),
    providerLifecycleUnavailable: http(new StandardRailError("PROVIDER_LIFECYCLE_UNAVAILABLE", {
      correlationId: CORRELATION_ID,
    })),
    // A paid submission whose claim did not commit (served with Retry-After):
    // nothing was claimed, and the identical signed submission is the retry.
    paymentAdmissionUnavailable: http(new StandardRailError("PAYMENT_ADMISSION_UNAVAILABLE", {
      correlationId: CORRELATION_ID,
    })),
    // The listing's open-order capacity refused the claim; nothing was claimed.
    outcomeCapacityExhausted: http(new StandardRailError("OUTCOME_CAPACITY_EXHAUSTED", {
      correlationId: CORRELATION_ID,
    })),
    requestSchemaInvalid: http(new StandardRailError("REQUEST_SCHEMA_INVALID", {
      message: "Request body does not match the outcome schema",
      fieldErrors: [{ path: "/registrantState", rule: "pattern", message: "must match pattern" }],
      correlationId: CORRELATION_ID,
    })),
    // The MCP wallet surface answers refusals through mcpError.
    mcpWalletAccessDenied: mcpError({
      code: "WALLET_ACCESS_DENIED",
      message: "Wallet authorization rejected",
      retryable: false,
    }),
  };
}

async function providerLifecycleRequestFixture() {
  const authorization = { type: "DaskiReadCap", scope: "status" };
  const request = {};
  const grant = await signEnvelope({
    artifactType: "ProviderLifecycleGrantV1",
    environment: "testnet",
    chainId: CHAIN_ID,
    audience: PROVIDER_AUDIENCE,
    signerKeyId: "gateway-lifecycle",
    account: privateKeyToAccount(FIXTURE_SIGNER_KEY),
    issuedAt: ISSUED_AT,
    validBefore: ISSUED_AT + 120,
    payload: {
      orderId: ORDER_ID,
      providerTaskId: PROVIDER_TASK_ID,
      action: "status",
      requestHash: canonicalHash(request),
      authorizationHash: canonicalHash(authorization),
      payer: address("a"),
    },
  });
  // The exact body service.performAction POSTs to the provider's lifecycle URL
  // for a capability read (completion 2: the provider demanded the nine-key
  // signed authorization instead of this stub).
  return {
    orderId: ORDER_ID,
    providerTaskId: PROVIDER_TASK_ID,
    action: "status",
    request,
    authorization,
    grant,
    payer: address("a"),
    gatewayAudience: PUBLIC_URL,
  };
}

// Hardhat's second well-known development key: a public test vector that
// signs the synthetic provider's lifecycle answer, never a production signer.
const FIXTURE_PROVIDER_KEY: Hex =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const FIXTURE_PROVIDER_AGENT_ID = "8327";

/**
 * The answer to an artifact read of a fulfilled order whose provider lists
 * its deliverables: the provider's signed lifecycle answer exactly as it
 * arrived, `result` (the A2A task) with the standard deliverables part
 * included, then the gateway's order fields and `deliverables`, the checked
 * list with {"kind": "artifact"} first. Each owner-action entry is what
 * POST /wallet/assets/action takes besides payer and authorization, with the
 * action's asset type. Produced by the gateway's own applyLifecycleResult over
 * a synthetic provider whose signed asset-action catalog holds the two
 * non-destructive actions named. A provider adds the part only when the
 * lifecycle POST names `deliverables` in daski-order-status-additions.
 */
async function orderArtifactDeliverablesFixture() {
  const provider = privateKeyToAccount(FIXTURE_PROVIDER_KEY);
  const account = { keyId: "key_0001", environment: "sandbox", keyPrefix: "ak_0001" };
  const text = { type: "string", minLength: 1, maxLength: 64 };
  const listing = {
    responseSchema: { type: "object", additionalProperties: false, required: ["keyId", "environment", "keyPrefix"],
      properties: { keyId: text, environment: text, keyPrefix: text } },
    commitment: { payload: { providerAgentId: FIXTURE_PROVIDER_AGENT_ID, providerAuthorityKey: provider.address,
      providerTerminalAttestationKey: provider.address } },
  };
  const result = {
    id: PROVIDER_TASK_ID,
    status: { state: "TASK_STATE_COMPLETED",
      message: { role: "ROLE_AGENT", parts: [{ kind: "text", text: "API account created." }] } },
    artifacts: [
      { artifactId: "account", name: "api_account_created", parts: [{ kind: "data", data: account }] },
      { artifactId: "deliverables", name: "deliverables", parts: [{ kind: "data", data: { [DELIVERABLES_PART_KEY]: {
        items: [
          { kind: "artifact" },
          { kind: "owner-action", actionId: "get-api-key", assetType: "api-account",
            providerAssetId: "00000000-0000-4000-8000-00000000a5e7", input: { keyId: account.keyId }, label: "API key" },
          { kind: "owner-action", actionId: "download-account-document", assetType: "api-account",
            providerAssetId: "00000000-0000-4000-8000-00000000a5e7",
            input: { documentId: "00000000-0000-4000-8000-00000000d0c1" }, label: "Account agreement (PDF)" },
        ],
      } } }] },
    ],
  };
  const completedAt = ISSUED_AT - 60;
  const attested = { orderId: ORDER_ID, taskId: PROVIDER_TASK_ID, state: "completed",
    resultHash: canonicalHash(result), completedAt };
  const unsigned = {
    orderId: ORDER_ID, taskId: PROVIDER_TASK_ID, state: "completed",
    operations: { schemaVersion: 1, revision: 3, observedAt: ISSUED_AT, fulfillment: null, support: null, recovery: null },
    result,
    terminalAttestation: { payload: attested, signature: await provider.signMessage({ message: { raw: canonicalHash(attested) } }) },
  };
  const answer = { ...unsigned, signature: await provider.signMessage({ message: { raw: canonicalHash(unsigned) } }) };
  const actions: Record<string, { actionId: string; assetType: string; destructive: boolean }> = {
    "get-api-key": { actionId: "get-api-key", assetType: "api-account", destructive: false },
    "download-account-document": { actionId: "download-account-document", assetType: "api-account", destructive: false },
  };
  const service = Object.assign(Object.create(StandardRailService.prototype), {
    providerWallets: COMMITTED_KEYS_ONLY,
    catalog: Object.assign(Object.create(StandardRailCatalog.prototype), {
      withinSchemaBudget: async (_listing: unknown, validate: () => void) => validate(),
      compiled: () => ({ response: compileClosedResponseSchema(listing.responseSchema) }),
    }),
    store: { persistOperations: async () => undefined },
    // No receipt in the fixture: an order without its settlement evidence answers null.
    signedReceipt: async () => null,
    assetActions: { activateCurrentAdmissions: async () => undefined,
      currentDefinition: (providerAgentId: string, actionId: string) =>
        providerAgentId === FIXTURE_PROVIDER_AGENT_ID ? actions[actionId] ?? null : null },
  }) as { applyLifecycleResult(...args: unknown[]): Promise<unknown> };
  const order = { orderId: ORDER_ID, providerTaskId: PROVIDER_TASK_ID, state: "FULFILLED", orderKey: hash("1") };
  return service.applyLifecycleResult(order, listing, answer, "artifact", ORDER_HANDLE);
}

/**
 * The headers of every provider lifecycle POST. A provider adds the order
 * status view (below) only when they ask for it.
 */
function providerLifecycleHeadersFixture() {
  return { ...PROVIDER_LIFECYCLE_HEADERS };
}

/**
 * The provider's sales tax statement exactly as the gateway passes it through
 * on a payer-authorized status read of a taxed order: a synthetic Denver sale
 * of $40.00 whose order paid a gross of 43660000 USDC atomic units. The gateway
 * validates the shape and that it adds up to the order's own gross.
 */
const ORDER_STATUS_SALES_TAX_GROSS = "43660000";
function orderStatusSalesTaxFixture() {
  const additions = orderStatusAdditionsSchema.parse({
    salesTax: {
      schemaVersion: 1,
      state: "CO",
      jurisdictionCode: "01-0006",
      priceUsd: "40.00",
      taxableAmountUsd: "40.00",
      jurisdictions: [
        { name: "Colorado", type: "state", rate: "0.029", taxUsd: "1.16" },
        { name: "Denver", type: "city", rate: "0.0515", taxUsd: "2.06" },
        { name: "Regional Transportation District", type: "district", rate: "0.01", taxUsd: "0.40" },
        { name: "Scientific and Cultural Facilities District", type: "district", rate: "0.001", taxUsd: "0.04" },
      ],
      fees: [],
      totalTaxUsd: "3.66",
      totalFeesUsd: "0.00",
      totalUsd: "3.66",
      paidUsd: "43.66",
      includedInPaidAmount: true,
    },
  });
  if (!salesTaxAddsUp(additions.salesTax!, ORDER_STATUS_SALES_TAX_GROSS)) throw new Error("sales tax fixture does not add up");
  return additions;
}

/**
 * The provider's shipment exactly as the gateway passes it through on a
 * payer-authorized status read of a shipped order: one synthetic parcel in
 * transit with an https tracking link, and one delivered without a link. The
 * Blue T provider vendors the same file and proves its builder emits it from
 * its parcel records.
 */
function orderStatusShipmentFixture() {
  return orderStatusAdditionsSchema.parse({
    shipment: {
      schemaVersion: 1,
      checkedAt: ISSUED_AT + 3_600,
      parcels: [
        {
          carrier: "gofo",
          trackingNumber: "GF0000000000000001",
          trackingUrl: "https://carrier.example/track?n=GF0000000000000001",
          status: "in_transit",
          deliveredAt: null,
        },
        {
          carrier: "usps",
          trackingNumber: "9400000000000000000002",
          trackingUrl: null,
          status: "delivered",
          deliveredAt: ISSUED_AT + 1_800,
        },
      ],
    },
  });
}

/**
 * The provider's input request and order documents exactly as the gateway
 * passes them through on a payer-authorized status read (and an order input
 * answer). Values are synthetic; the shape is validated by the gateway's own
 * schema, which mirrors the provider's.
 */
function orderStatusInputRequestFixture() {
  return orderStatusAdditionsSchema.parse({
    inputRequest: {
      schemaVersion: 1,
      requestedAt: ISSUED_AT,
      cause: "supplier_attention",
      summary: "Northwest, our filing agent, could not complete this filing with the information on file " +
        "and did not say which detail is wrong. Review every field below, correct anything that is " +
        "wrong, and resubmit the complete request. Fields marked withheld must be provided again. " +
        "If everything is correct, contact support.",
      reason: null,
      fields: [
        { path: "entity", label: "Entity", value: "US-WY:synthetic-labs", status: "as_submitted", editable: false },
        { path: "formData.responsible_party.first_name", label: "Responsible Party: First Name",
          value: "Riley Chen", status: "as_submitted", editable: true },
        { path: "formData.responsible_party.last_name", label: "Responsible Party: Last Name",
          value: "personally", status: "as_submitted", editable: true },
        { path: "formData.responsible_party.dob", label: "Responsible Party: Dob", value: null, status: "withheld", editable: true },
        { path: "formData.ssn", label: "Social Security Number", value: null, status: "withheld", editable: true },
        { path: "formData.ein_has_employees", label: "Employees in the next 12 months", value: false,
          status: "as_submitted", editable: true },
        { path: "filingProfile.presidents[0].lastName", label: "Filed from the entity's records: President 1: Last name",
          value: "Chen", status: "set_by_daski", editable: false },
      ],
    },
    documents: [{
      documentId: "8d42e3f9-1111-4222-8333-944455556666",
      title: "Rejection Notice",
      type: "Rejection Notice",
      receivedAt: ISSUED_AT,
    }],
  });
}

/**
 * The closed request shapes the confirmation handler accepts per action and
 * phase (its `exact` key sets), plus the submission modes. A consumer that
 * builds a prepare, submit, or check request proves it against these key sets
 * offline; the gateway rejects any other shape with CONFIRMATION_REQUEST_INVALID.
 */
function confirmationRequestShapesFixture() {
  return {
    schemaVersion: 1,
    submissionModes: [...CONFIRMATION_SUBMISSION_MODES],
    sponsoredRequires: "eoa",
    shapes: CONFIRMATION_REQUEST_SHAPES,
    directShapes: CONFIRMATION_DIRECT_REQUEST_SHAPES,
    reviewProtocol: 2,
    reaffirm: ["phase","submission","reviewProtocol","operationId"],
    supersession: { identifiers: ["supersedesOperationId","supersedesPreparationId"], acknowledgement:"acknowledgeSameNonce" },
  };
}

/**
 * The direct-mode calls prepare returns for a contract-account payer, built
 * by the same function the handler uses, with the chain facts they derive
 * from: the buyer's validator is proved against this exact shape.
 */
function confirmationDirectCallFixture() {
  const facts = {
    chainId: CHAIN_ID,
    eas: address("e"),
    schemaUid: hash("5"),
    orderKey: hash("1"),
    recipient: address("b"),
    currentUid: hash("2"),
  };
  const data = encodeAbiParameters(parseAbiParameters("bytes32 orderKey,uint8 confirmation"), [facts.orderKey, 1]);
  return {
    schemaVersion: 1,
    facts,
    attest: {
      confirmation: "Confirmed",
      call: directConfirmationCall({
        chainId: facts.chainId, easAddress: facts.eas, schema: facts.schemaUid, currentUid: facts.currentUid,
        action: "attest", recipient: facts.recipient, data,
      }),
    },
    revoke: {
      call: directConfirmationCall({
        chainId: facts.chainId, easAddress: facts.eas, schema: facts.schemaUid, currentUid: facts.currentUid, action: "revoke",
      }),
    },
  };
}

/**
 * Deployed sponsored profiles, produced by the same typed-data and result
 * builders as live prepare. Facts are inputs for independent consumer validation.
 * confirmation-sponsored-preparation.json keeps exactly the two profiles that
 * consumers released before Base Sepolia's 2026-10-22 EAS upgrade assert, since
 * the release engine runs each released consumer against these fixtures; every
 * later profile has its own file.
 */
/** The deployment each fixture entry was generated from, so the files stay byte-for-byte stable. */
const FIXTURE_DEPLOYMENTS: Record<EasProfileId, { chainId: number; contractVersion: string; implementation: Address; implementationCodeHash: Hex }> = {
  "eas-native-1.0.1": { chainId: 8453, contractVersion: "1.0.1", implementation: "0xbEb5Fc579115071764c7423A4f12eDde41f106Ed",
    implementationCodeHash: "0x16b293cd7ed66fa1e03076e5847c59b146a83c187d991c42fe6056b3c1cc0513" },
  "eas-native-1.2.0": { chainId: 84532, contractVersion: "1.2.0", implementation: "0xC0D3c0D3C0d3c0D3c0D3C0D3c0D3c0d3c0d30021",
    implementationCodeHash: "0x703f246f804f8d4b315fd7b5fc504671f726230373571e02b69794d0f2614fd7" },
  "eas-native-1.4.1-beta.3": { chainId: 84532, contractVersion: "1.4.1-beta.3", implementation: "0xc919d2C8d3a7B617feA7604b68D862027bD02e64",
    implementationCodeHash: "0x5b1a9eac43a2752a4f6b83617cd580cf17abc5b15812c3cea6c26c4dd68fa721" },
};

function confirmationSponsoredPreparationFixture(ids: readonly EasProfileId[]) {
  const eas = "0x4200000000000000000000000000000000000021" as const;
  return {
    schemaVersion: 1,
    profiles: Object.values(EAS_PROFILES).map((profile, index) => ({ profile, index })).filter(({ profile }) => ids.includes(profile.id)).map(({ profile, index }) => {
      const facts = {
        chainId: FIXTURE_DEPLOYMENTS[profile.id].chainId, eas, schemaUid: hash("5"), reputationStorage: address("c"),
        orderKey: hash("1"), payer: address("a"), recipient: address("b"), currentUid: hash("2"),
        nonce: "7", submissionsUsed: 1, timestamp: ISSUED_AT, admissionDeadline: String(ISSUED_AT + 300),
      };
      const observation: EasProfileObservation = {
        profileId: profile.id, contractVersion: FIXTURE_DEPLOYMENTS[profile.id].contractVersion, domainVersion: profile.domainVersion,
        implementation: FIXTURE_DEPLOYMENTS[profile.id].implementation, implementationCodeHash: FIXTURE_DEPLOYMENTS[profile.id].implementationCodeHash,
        domainSeparator: easDomainSeparator(facts.chainId, eas, profile.domainVersion),
        chainId: facts.chainId, easAddress: eas, blockNumber: "12345", blockHash: hash("d"),
        timestamp: String(facts.timestamp),
      };
      const summary = { orderKey: facts.orderKey, submissionsUsed: facts.submissionsUsed,
        revocationAvailable: true, finalAttestation: false };
      const result = (action: "confirmation" | "revoke-confirmation") => sponsoredConfirmationPreparationResult({
        summary,
        preparationId: `00000000-0000-4000-8000-000000000${index + 1}0${action === "confirmation" ? 1 : 2}`,
        currentRefUid: facts.currentUid,
        typedData: sponsoredConfirmationTypedData({
          profileId: profile.id, chainId: facts.chainId, easAddress: eas, action, schema: facts.schemaUid,
          currentUid: facts.currentUid, nonce: BigInt(facts.nonce), deadline: BigInt(facts.admissionDeadline),
          signer: facts.payer,
          ...(action === "confirmation" ? { recipient: facts.recipient,
            data: encodeAbiParameters(parseAbiParameters("bytes32 orderKey,uint8 confirmation"), [facts.orderKey, 1]) } : {}),
        }),
        profile: observation,
        admissionExpiresAt: new Date(Number(facts.admissionDeadline) * 1000).toISOString(),
      });
      return { facts, attest: { confirmation: "Confirmed", result: result("confirmation") },
        revoke: { result: result("revoke-confirmation") } };
    }),
  };
}

const fixtures: Record<string, () => unknown | Promise<unknown>> = {
  "mcp-tool-surface.json": mcpSurfaceFixture,
  "confirmation-request-shapes.json": confirmationRequestShapesFixture,
  "confirmation-direct-call.json": confirmationDirectCallFixture,
  "confirmation-sponsored-preparation.json": () => confirmationSponsoredPreparationFixture(["eas-native-1.0.1", "eas-native-1.2.0"]),
  "confirmation-sponsored-preparation-eas-1.4.1-beta.3.json": () => confirmationSponsoredPreparationFixture(["eas-native-1.4.1-beta.3"]),
  "mcp-result.json": mcpResultFixture,
  "payment-challenge-prepared.json": preparedPaymentChallengeFixture,
  "payment-required-extensions.json": paymentRequiredExtensionsFixture,
  "payment-required-sign-ready.json": paymentRequiredSignReadyFixture,
  "wallet-challenge.json": walletChallengeFixture,
  "order-action-challenge.json": orderActionChallengeFixture,
  "standard-rail-error.json": standardRailErrorFixture,
  "provider-lifecycle-request.json": providerLifecycleRequestFixture,
  "provider-lifecycle-headers.json": providerLifecycleHeadersFixture,
  "order-status-input-request.json": orderStatusInputRequestFixture,
  "order-status-sales-tax.json": orderStatusSalesTaxFixture,
  "order-status-shipment.json": orderStatusShipmentFixture,
  "order-artifact-deliverables.json": orderArtifactDeliverablesFixture,
};

describe("wire fixtures", () => {
  for (const [file, build] of Object.entries(fixtures)) {
    it(`${file} is exactly what the gateway emits`, async () => {
      const value = JSON.parse(JSON.stringify(await build())) as unknown;
      const target = path.join(fixturesDir, file);
      if (update) {
        mkdirSync(fixturesDir, { recursive: true });
        writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`);
      }
      expect(existsSync(target), `${file} is missing — run with UPDATE_WIRE_FIXTURES=1`).toBe(true);
      expect(JSON.parse(readFileSync(target, "utf8"))).toEqual(value);
    });
  }

  it("index.json lists every fixture and nothing else", () => {
    const index = JSON.parse(readFileSync(path.join(fixturesDir, "index.json"), "utf8")) as {
      fixtures: Record<string, { consumers: string[] }>;
    };
    const onDisk = readdirSync(fixturesDir).filter((name) => name !== "index.json").sort();
    expect(Object.keys(index.fixtures).sort()).toEqual(Object.keys(fixtures).sort());
    expect(onDisk).toEqual(Object.keys(fixtures).sort());
    for (const entry of Object.values(index.fixtures)) {
      expect(entry.consumers.length).toBeGreaterThan(0);
    }
  });

  it("ordinary results carry the serialized JSON in the text block and in structuredContent", () => {
    const { success } = mcpResultFixture();
    expect(success.content[0]).toEqual({
      type: "text",
      text: JSON.stringify({ orderHandle: ORDER_HANDLE, state: "FULFILLED" }),
    });
    expect(success.structuredContent).toEqual({ orderHandle: ORDER_HANDLE, state: "FULFILLED" });
  });

  it("the prepared challenge nests paymentRequired beside preflight and mirrors it in _meta", () => {
    const prepared = preparedPaymentChallengeFixture();
    const body = prepared.structuredContent as { paymentRequired: unknown; preflight: { intentId: string } };
    expect(prepared._meta?.["x402/payment-required"]).toEqual(body.paymentRequired);
    expect(body.preflight.intentId).toBe(INTENT_ID);
    expect(prepared.isError).toBeUndefined();
  });

  it("wallet and order-action challenges nest the sign request under `challenge`", () => {
    const wallet = walletChallengeFixture();
    const action = orderActionChallengeFixture();
    expect(wallet.authorizationRequired).toBe(true);
    expect(wallet.challenge.signRequest.domain.name).toBe("DaskiStandardWallet");
    expect(action.authorizationRequired).toBe(true);
    expect(action.challenge.signRequest.domain.name).toBe("DaskiStandardOrder");
  });
});
