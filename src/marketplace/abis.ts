import { parseAbi } from "viem";

export const agentIndexAbi = parseAbi([
  "function resolve(address wallet) view returns (uint256 agentId,bool found)",
]);

export const identityRegistryAbi = parseAbi([
  "function ownerOf(uint256 agentId) view returns (address)",
  "function tokenURI(uint256 agentId) view returns (string)",
  "function getAgentWallet(uint256 agentId) view returns (address)",
]);

export const providerRegistryAbi = parseAbi([
  "function getProvider(uint256 agentId) view returns ((uint256 agentId,uint256 registrationTime,bool isActive))",
  "function getProviderCount() view returns (uint256)",
  "function getProviderIdsPaginated(uint256 offset,uint256 limit) view returns (uint256[] page)",
]);

export const serviceRegistryAbi = parseAbi([
  "function getService(bytes32 serviceId) view returns ((uint256 providerAgentId,bytes32 serviceId,string serviceSlug,string version,string serviceURI,address serviceWallet,address serviceWalletOwner,address serviceWalletAgentWallet,uint64 createdAt,bool active))",
  "function getServicesByProviderPaginated(uint256 providerAgentId,uint256 offset,uint256 limit) view returns (bytes32[] page)",
  "function getServiceCountByProvider(uint256 providerAgentId) view returns (uint256)",
]);

export const reputationStorageAbi = parseAbi([
  "function getRecordCount() view returns (uint256)",
  "function recordKeys(uint256 index) view returns (bytes32)",
  "function getRecord(bytes32 orderKey) view returns ((bytes32 orderKey,bytes32 authorizationKey,uint256 providerAgentId,bytes32 serviceId,address payer,address providerOwner,address providerAgentWallet,address providerPayee,address canonicalToken,uint256 grossAmount,uint64 paidAt,bytes32 providerIdentitySnapshotHash,bytes32 listingManifestHash,bytes32 releaseEvidenceHash,uint8 outcome,uint8 confirmation,uint64 outcomeAttestationDelay,uint64 outcomeTimestamp,uint64 confirmationTimestamp,uint8 confirmationTransitions,bool outcomeRecorded,bool reputationEligible,bytes32 currentConfirmationUid))",
  "function refundedAmount(bytes32 orderKey) view returns (uint256)",
  "function getProviderStats(uint256 id) view returns (uint256 completed,uint256 failed,uint256 canceled,uint256 confirmed,uint256 notConfirmed,uint256 transactions)",
  "function getServiceStats(bytes32 id) view returns (uint256 completed,uint256 failed,uint256 canceled,uint256 confirmed,uint256 notConfirmed,uint256 refundedAmount,uint256 transactions)",
  "function totalPaidByProvider(uint256 id) view returns (uint256)",
  "function refundedAmountByProvider(uint256 id) view returns (uint256)",
  "function outcomeDelayTotalByProvider(uint256 id) view returns (uint256)",
  "function confirmedWeightByProvider(uint256 id) view returns (uint256)",
  "function notConfirmedWeightByProvider(uint256 id) view returns (uint256)",
  "function totalPaidByService(bytes32 id) view returns (uint256)",
  "function confirmedWeightByService(bytes32 id) view returns (uint256)",
  "function notConfirmedWeightByService(bytes32 id) view returns (uint256)",
  "function version() view returns (string)",
  "function getRecovery(bytes32 orderKey) view returns (uint64 recoveredAt, bytes32 evidenceHash, bytes32 attestationUid)",
  "function recoveredCount(uint256 providerAgentId) view returns (uint256)",
  "function recoveredByService(bytes32 serviceId) view returns (uint256)",
]);

/**
 * Every ReputationStorage event that changes what `getRecord`,
 * `refundedAmount` or `getRecovery` answer for an order (each names the order
 * as its first indexed topic), and the proxy's `Upgraded`, which can change
 * `version()`. Enums are `uint8` in event signatures.
 */
export const reputationStorageEventsAbi = parseAbi([
  "event StandardOrderRegistered(bytes32 indexed orderKey, bytes32 indexed authorizationKey, uint256 indexed providerAgentId, bytes32 serviceId, address payer, uint256 grossAmount, bool reputationEligible)",
  "event OutcomeRecorded(bytes32 indexed orderKey, uint256 indexed providerAgentId, address indexed payer, bytes32 serviceId, uint8 outcome, uint256 attestationDelay, bytes32 attestationUid)",
  "event BuyerConfirmationSubmitted(bytes32 indexed orderKey, uint256 indexed providerAgentId, address indexed payer, bytes32 serviceId, uint8 confirmation, bytes32 attestationUid, bytes32 refUid, uint8 submissionCount)",
  "event BuyerConfirmationRevoked(bytes32 indexed orderKey, bytes32 indexed attestationUid, uint256 indexed providerAgentId, bytes32 serviceId, address payer, uint8 submissionCount)",
  "event ReputationRefunded(bytes32 indexed orderKey, bytes32 indexed serviceId, uint256 delta, uint256 cumulativeRefunded, bytes32 refundEvidenceHash)",
  "event OrderRecoveryRecorded(bytes32 indexed orderKey, uint256 indexed providerAgentId, bytes32 indexed serviceId, bytes32 evidenceHash, bytes32 attestationUid)",
  "event Upgraded(address indexed implementation)",
]);
