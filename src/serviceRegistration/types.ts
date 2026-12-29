import type { Address, Hex } from "viem";
import type { SignedEnvelope } from "../standardRail/types.js";

export interface ProviderServiceRegistrationIntentV1 {
  providerAgentId: string;
  serviceId: Hex;
  serviceSlug: string;
  serviceVersion: string;
  providerPayee: Address;
  serviceContractHash: Hex;
  skillContractSetHash: Hex;
  skills: Array<{
    skillId: string;
    skillContractHash: Hex;
  }>;
  railPolicyHash: Hex;
  registrationNonce: Hex;
  /** Absent legacy payloads remain byte-for-byte signed revision zero. */
  targetRevision?: number;
}

export type ProviderServiceRegistrationIntentEnvelope =
  SignedEnvelope<ProviderServiceRegistrationIntentV1>;

export interface ProviderServiceRegistrationEvidenceV1 {
  registrationId: string;
  preparedRegistrationHash: Hex;
  expectedState: "PREPARED" | "EVIDENCE_PENDING";
  splitterTransactionHashes: Array<{
    listingId: string;
    transactionHash: Hex;
  }>;
  evidenceNonce: Hex;
}

export type ProviderServiceRegistrationEvidenceEnvelope =
  SignedEnvelope<ProviderServiceRegistrationEvidenceV1>;

export interface PublishedServiceLegal {
  marketplaceTermsUrl: string;
  marketplacePrivacyUrl: string;
  providerLegalName: string;
  providerTermsUrl: string;
  providerPrivacyUrl: string;
}

export interface PublishedAssetActionContract {
  ownershipPolicy: "owner-only";
  effect: "read" | "mutate" | "destructive";
  replayPolicy:
    | "stable-result"
    | "regenerate-ephemeral"
    | "redacted-after-window";
  retentionSeconds: number;
  confirmationSummarySchema?: Record<string, unknown>;
  confirmationSummaryTemplate?: Record<string, unknown>;
}

export interface PublishedSkillContract {
  skillId: string;
  skillContractHash: Hex;
  /**
   * Mutable availability, deliberately OUTSIDE the hashed contract: a
   * provider pauses or resumes a skill through card refresh without minting
   * a new listing version or splitter.
   */
  acceptingNewOrders: boolean;
  presentation: {
    name: string;
    description: string;
    examples: string[];
    tags: string[];
    documentationUrl: string;
  };
  contract: {
    inputSchema: Record<string, unknown>;
    resultSchema: Record<string, unknown>;
    pricing: Record<string, unknown>;
    paymentRequired: boolean;
    requiresAssetOwnership: boolean;
    assetType: string | null;
    fulfillmentMode: "automated" | "human" | "hybrid";
    purchaseReadiness: "payer_dns" | null;
    capacity: { maxOpenOrders: number };
    deadlines: Record<string, unknown>;
    assetAction: PublishedAssetActionContract | null;
  };
}

/**
 * A free skill input field that also takes the file itself: the client sends
 * the file's bytes to `uploadUrl` (on the card's origin) and merges the
 * returned input fragment into the skill input in place of `field`.
 */
export interface FreeSkillFileInput {
  /** The skill input property that otherwise takes an HTTPS link to the file. */
  field: string;
  /** Lowercase `type/subtype` values without parameters. */
  mediaTypes: string[];
  maxBytes: number;
  uploadUrl: string;
}

/**
 * Presentation of a card skill that is not a registered listing: an owner
 * action on a purchased asset or a free skill called on the provider's own
 * A2A endpoint. Display only: it binds nothing, is outside every hashed
 * contract and never makes a skill purchasable.
 */
export interface SupplementarySkillPresentation {
  skillId: string;
  name: string;
  description: string;
  tags: string[];
  documentationUrl: string | null;
  /** The card's Daski v1 access mode, for example "open-free-a2a". */
  access: string | null;
  paymentRequired: boolean | null;
  assetType: string | null;
  /**
   * An open free skill's valid file-input declaration. The key is present
   * only when the card declares one, so the stored hash of every entry
   * without one is unchanged.
   */
  fileInputs?: FreeSkillFileInput[];
}

/** A company named on a listing, with its own site and logo when given. */
export interface ListingCompany {
  name: string;
  websiteUrl: string | null;
  logoUrl: string | null;
}

/** The period one price covers, for example one year. Display only: it renews nothing. */
export interface ListingPriceTerm {
  unit: "day" | "month" | "year";
  count: number;
}

/** The least a first purchase costs now, in atomic USDC. Display only: the quote sets the price. */
export interface ListingStartingPrice {
  currency: "USDC";
  amountAtomic: string;
}

/**
 * Optional display information about a service (listingPresentation.ts). It
 * binds nothing and is outside every hashed contract.
 */
export interface ServiceListingPresentation {
  /** The company that does the work, when it is not the seller. */
  fulfilledBy?: ListingCompany;
  priceTerm?: ListingPriceTerm;
  startingPrice?: ListingStartingPrice;
  /** What the agent will ask the buyer for, and the conditions worth knowing first. */
  beforeYouBuy?: { asksFor: string[]; goodToKnow: string[] };
}

export interface ProviderServiceCard {
  name: string;
  description: string;
  providerAgentId: string;
  service: {
    serviceId: Hex | null;
    slug: string;
    version: string;
    categoryFamily: string;
    serviceType: string;
    jurisdictions: string[];
    lifecycle: string;
    turnaroundEstimate: string;
    acceptingNewOrders: boolean;
  };
  standardRail: {
    origin: string;
    providerAudience: string;
    quoteUrl: string;
    dispatchUrl: string;
    dispatchStatusUrl: string;
    lifecycleUrl: string;
    assetQueryUrl: string;
    assetActionUrl: string;
  };
  legal: PublishedServiceLegal;
  serviceContractHash: Hex;
  skillContractSetHash: Hex;
  skills: PublishedSkillContract[];
  /**
   * Absent on cards stored before it existed; the next refresh fills it.
   */
  supplementarySkills?: SupplementarySkillPresentation[];
  /**
   * Present only when the card gives some, so the stored hash of every card
   * without it is unchanged.
   */
  listing?: ServiceListingPresentation;
}

export interface GatewayListingPreparationV1 {
  registrationId: string;
  listingId: string;
  listingKey: Hex;
  providerAgentId: string;
  serviceId: Hex;
  serviceSlug: string;
  serviceVersion: string;
  skillId: string;
  skillContractHash: Hex;
  skillContractSetHash: Hex;
  providerIntentHash: Hex;
  canonicalToken: Address;
  providerPayee: Address;
  daskiCommissionReceiver: Address;
  commissionBps: number;
  splitterFactory: Address;
  splitterDeploymentSalt: Hex;
  policyVersionHash: Hex;
  listingEpoch: string;
}

export interface GatewaySkillControlProfileV1 {
  registrationId: string;
  providerAgentId: string;
  providerIntentHash: Hex;
  serviceId: Hex;
  serviceSlug: string;
  skillId: string;
  skillContractHash: Hex;
  policyVersionHash: Hex;
  providerEndpoint: string;
  ownershipPolicy: "owner-only";
  effect: "read" | "mutate" | "destructive";
  replayPolicy:
    | "stable-result"
    | "regenerate-ephemeral"
    | "redacted-after-window";
  retentionSeconds: number;
  walletAuthorizationRequired: true;
  delayedConfirmationRequired: boolean;
  confirmationSummarySchemaHash: Hex | null;
  confirmationSummaryTemplateHash: Hex | null;
}

export interface PreparedChainTransaction {
  kind: "splitter-deployment";
  listingId: string | null;
  to: Address;
  data: Hex;
  value: "0";
}

export interface PreparedListing {
  listingId: string;
  listingKey: Hex;
  skillId: string;
  skillContractHash: Hex;
  paymentRequired: boolean;
  acceptingNewOrders: boolean;
  deploymentRequired: boolean;
  reused: boolean;
  splitterAddress: Address | null;
  preparation: SignedEnvelope<GatewayListingPreparationV1> | null;
  controlProfile: SignedEnvelope<GatewaySkillControlProfileV1> | null;
  transaction: PreparedChainTransaction | null;
}

export interface PreparedServiceRegistration {
  registrationId: string;
  state:
    | "PREPARED"
    | "EVIDENCE_PENDING"
    | "ACTIVE"
    | "SUPERSEDED"
    | "REJECTED";
  providerAgentId: string;
  serviceId: Hex;
  serviceSlug: string;
  serviceVersion: string;
  agentCardUrl: string;
  serviceWallet: Address;
  providerPayee: Address;
  providerIntentHash: Hex;
  railPolicyHash: Hex;
  marketplaceEnabled: boolean;
  listings: PreparedListing[];
}
