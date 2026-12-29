# Provider service registration v1

This document defines the public, gateway-optional enrollment path implemented
by Daski Gateway. It does not change whether a provider or service is valid on
chain. Canonical provider identity and service state remain in ERC-8004,
ProviderRegistry, and ServiceRegistry.

`DYNAMIC_SERVICE_REGISTRATION_ENABLED` defaults to `true` and exposes the
registration, service-first catalog, and operator visibility resources.
`CATALOG_OPERATOR_TOKEN` is required while this route group is enabled.
Checkout uses active database-backed registrations. Disabling the route group
does not stop existing listings, their refresh, or order recovery. Use
per-service operator visibility to stop discovery and new commerce.

## Provider workflow

A provider:

1. registers its ERC-8004 identity and Daski provider row;
2. registers the service through ServiceRegistry with its own wallet;
3. publishes a Daski v2 Agent Card at the finalized on-chain `serviceURI`;
4. reads `GET /public/v3/registration-policy`;
5. signs and posts one complete registration intent;
6. verifies and durably stores the returned preparation;
7. broadcasts any returned deterministic splitter deployments with its wallet;
8. signs and submits the finalized transaction hashes.

The gateway never accepts a caller-selected card URL and never receives the
provider private key. Direct registration on chain remains interoperable but is
not crawled or automatically shown by this gateway.

## Resources

- `GET /public/v3/registration-policy`
- `POST /v1/service-registrations`
- `GET /v1/service-registrations/{registrationId}`
- `POST /v1/service-registrations/{registrationId}/evidence`
- `GET /public/v3/services`, optionally `?limit=` (1 to 100, 50 by default)
  and `?providerAgentId=` (one provider's services, filtered before the limit)
- `GET /public/v3/services/{serviceId}`
- `PUT /operator/v1/services/{registrationId}/visibility`
- `GET /public/v3/providers/{agentId}/approval`,
  `PUT` and `DELETE /operator/v1/providers/{agentId}/approval`
  ([hosted provider approvals](provider-approvals.md))

A paid listing is sold through its provider's control profile. A provider
registered on one of `HOSTED_PROVIDER_ORIGINS` that the manifest carries no
profile for is sold once the gateway approves it: on activation and on a
one-minute sweep when its invite authorizes admission, or by an operator.

The initial POST requires an `Idempotency-Key` of 8–128 URL-safe characters.
The same provider/key/body returns the persisted resource; using the same key
for another body is a conflict. One service may have only one pending revision.

## Request limits and retry pacing

Registration GET polls and POSTs share **10 requests per client IP per
60-second window** (an IPv6 client is counted per /64), across all services
and `/v1/owner-swaps`. Signed provider
requests use the same budget. A shared global budget is the smaller of 100 and
`STATE_CHANGE_GLOBAL_MAX_PER_MINUTE` requests per minute. POSTs also have a
20-per-minute resource budget, keyed by provider ID when present, otherwise by
registration ID. These buckets are shared across gateway replicas.

An exhausted bucket returns HTTP 429 with `error.code: "RATE_LIMITED"` and
`Retry-After` as a positive integer number of seconds until that bucket resets
(rounded up). `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and
`X-RateLimit-Reset` (Unix seconds) describe the last checked bucket. These
headers, including `Retry-After`, are exposed to browser clients through CORS.

Provider registration clients must coordinate polls and posts across services:
space requests at least six seconds apart per client IP, leave room for other
callers sharing that IP, and pause all registration work for at least
`Retry-After` seconds on 429. Add jitter when retrying; another bucket may still
be exhausted. Preserve the intent body and idempotency key, or the accepted
evidence envelope, on retries. A 202 means evidence verification is pending:
poll at the same paced rate and re-post accepted evidence after a transient
verification failure. For three services, polling each once every 30 seconds
leaves four requests per minute for posts or other registration work.

## Signed envelope

Both provider messages use the closed JSON envelope below. Signatures are
secp256k1 personal signatures over the gateway canonical artifact-payload hash.

```json
{
  "artifactType": "ProviderServiceRegistrationIntentV1",
  "schemaVersion": 1,
  "environment": "testnet",
  "chainId": 84532,
  "audience": "https://gateway.example",
  "signerKeyId": "provider-authority",
  "issuedAt": 0,
  "validBefore": 0,
  "payload": {},
  "signature": "0x…65-bytes"
}
```

The domain must match the gateway policy. The validity window is at most ten
minutes, and the recovered signer must be the current finalized ERC-8004 owner
or agent wallet for the provider. Exact persisted retries remain recoverable
after the initial validity window; new or altered messages do not.

### `ProviderServiceRegistrationIntentV1`

The payload is closed and contains:

- `providerAgentId`, `serviceId`, `serviceSlug`, and `serviceVersion`;
- `providerPayee`;
- `serviceContractHash`;
- `skillContractSetHash`;
- sorted unique `skills[]` entries containing `skillId` and
  `skillContractHash` for every paid or free skill;
- `railPolicyHash`;
- a unique 32-byte `registrationNonce`.

The service contract hash binds the on-chain service identity, open taxonomy,
jurisdictions, lifecycle and order-acceptance state, every same-origin
standard-rail endpoint, provider/marketplace legal metadata, and the complete
skill-contract set hash. Presentation-only name, description, turnaround, and
skill presentation changes are deliberately outside it. The gateway compares
the service hash, every skill entry, and the complete skill set hash with the
card read from the finalized chain URI. This makes endpoint/legal drift and
free mutation/destructive actions part of provider consent as well as paid
skills.

### `ProviderServiceRegistrationEvidenceV1`

The payload contains `registrationId`, the canonical
`preparedRegistrationHash`, `expectedState`, unique
`splitterTransactionHashes[]`, and a unique 32-byte `evidenceNonce`.
Evidence is rechecked against finalized canonical receipts, factory bytecode,
CREATE2 address derivation, emitted deployment data, and live splitter
immutables before activation. A deployment transaction's input must be the
prepared `transaction.data`, which never carries a builder code, either alone
or followed by exactly one well-formed ERC-8021 schema-0 attribution suffix
that the provider appended when it sent the transaction; any other trailing
bytes are refused.

### Evidence authentication failures

A rejected evidence envelope returns HTTP 401 with
`error.code: "EVIDENCE_AUTH_INVALID"`, a generic `error.message`, and a stable
`error.reason`. Raw verifier messages, signatures, payloads, and RPC details
are never returned in this body.

| Reason | Meaning |
| --- | --- |
| `envelope_invalid` | Envelope is not an object with exactly the required fields. |
| `domain_mismatch` | Artifact type, schema, environment, chain, audience, or signer key ID differs. |
| `validity_invalid` | Invalid timestamps, a window longer than ten minutes, or issuance more than 30 seconds in the future. |
| `envelope_expired` | Validity has ended or issuance is more than ten minutes old. |
| `signature_invalid` | Signature is malformed or cannot be recovered. |
| `signer_mismatch` | Recovered signer is neither the current owner nor agent wallet. |
| `payload_invalid` | Payload shape, state, identifiers, hashes, or uniqueness rules fail. |
| `authority_invalid` | Provider is absent, inactive, or has invalid chain authority. |
| `authority_unavailable` | Live provider authority could not be read; retry after the outage. |
| `verification_failed` | An unexpected verifier failure occurred; inspect operator logs. |

Operators receive warn-level diagnostics with the registration ID and a
sanitized `errorMessage` on both initial authentication rejection and
background evidence verification failure. Authentication warnings also include
`reason`. Background failures leave evidence pending for resubmission.

## Card contract

The Daski extension key is `https://daski.io/a2a/v2`. It is a closed,
versioned object. Unknown extension fields fail closed. Category and service
type are bounded open identifiers; they are not admission allowlists.

Each skill publishes presentation plus a contract containing closed
input/result schemas, USDC pricing, capacity/deadline bounds,
`acceptingNewOrders`, and optional asset-action metadata. Payment status is
derived from canonical pricing and must agree with the duplicated boolean.
An action is exposed only when it has an admitted, gateway-signed control
profile. Unknown action fields/effects fail closed, and destructive actions
require delayed confirmation metadata that binds at least one request field.

Normal card revisions retain the on-chain service version and `serviceId`.
A deliberate ServiceRegistry version change creates a distinct service
identity, listing keys, and splitters.

### Free skill file inputs

Skills the card's A2A skill list presents that are not registered listings are
kept for display only, outside every hashed contract: owner actions and free
skills. Their Daski v1 metadata, `extensions["https://daski.io/a2a/v1"].skills[<skillId>]`,
gives `access`, `paymentRequired` and `assetType`. A malformed entry is left
out and never fails the card.

An open free skill (`access: "open-free-a2a"`, `paymentRequired: false`) may
also declare `fileInputs`: input fields that take an HTTPS link to a file and
also accept the file itself, uploaded to the provider.

```json
"fileInputs": [{
  "field": "logoUrl",
  "mediaTypes": ["image/png", "image/jpeg", "image/svg+xml"],
  "maxBytes": 20971520,
  "uploadUrl": "https://provider.example/files/print-shop/preview-print/logoUrl"
}]
```

- 1 to 4 entries, each exactly these four keys, with distinct `field` values.
- `field` matches `^[A-Za-z][A-Za-z0-9_]{0,63}$`.
- `mediaTypes`: 1 to 16 lowercase `type/subtype` values, without parameters
  or wildcards.
- `maxBytes`: an integer from 1 to 104,857,600 (100 MB).
- `uploadUrl`: HTTPS on the card's own origin, without credentials or a
  fragment (no `#` at all, even an empty one). The gateway keeps it in
  normalized form.

A declaration that breaks any rule is left out whole and the skill is still
listed; one on any other skill is ignored. The gateway publishes a valid
declaration as `freeSkills[].fileInputs` in `/public/v3/services` and the
detail view, and leaves the key out when there is none, so a card that
declares none is stored exactly as before. The gateway never receives the
file: a client sends the file's bytes to `uploadUrl` and merges the input
fragment the provider returns into the skill input in place of `field`.

## Visibility and refresh

A successfully activated Base Sepolia registration defaults visible. A Base
Mainnet registration defaults hidden. This is a gateway database decision only.

The gateway refreshes the service/provider authority at the configured chain
finality and reloads the card every 240 seconds by default. Presentation may use
a last-known-good card for up to 24 hours. New commerce requires successful
authority and card validation within five minutes. Registration, activation,
and refresh use live registry reads; RPC failures do not renew freshness.
A refresh reads one block of the configured finality tag and, pinned to it,
one Multicall3 call: the provider's active flag, owner and agent wallet, and
the service's row. It reads no reputation statistics.
Contract, authority, payee, URI, or rail-policy drift
fails closed and requires a new signed revision. Existing orders remain bound
to their immutable historical listing snapshots.

Operator visibility changes are authenticated and audited. Visibility affects
discovery and future commerce only; it does not invalidate chain state or
interrupt already admitted order recovery.

## Listing information

A card may give buyers optional display information about its service, in
`extensions["https://daski.io/a2a/v1"].listing`:

```json
"listing": {
  "fulfilledBy": {
    "name": "Example Laboratory",
    "websiteUrl": "https://laboratory.example/",
    "logoUrl": "https://provider.example/partner-logos/laboratory.png"
  },
  "priceTerm": { "unit": "year", "count": 1 },
  "startingPrice": { "currency": "USDC", "amountAtomic": "4800000" },
  "beforeYouBuy": {
    "asksFor": ["The sample's name and what to test it for"],
    "goodToKnow": ["A paid order can't be cancelled."]
  }
}
```

- `fulfilledBy` names the company that does the work, when it is not the
  seller. `name` is one line of at most 80 characters. The URLs are optional:
  credential-free HTTPS, at most 2,048 characters, without a fragment. A logo
  reads best as a square image that works on white.
- `priceTerm` is the period one price covers: `unit` is `day`, `month` or
  `year`, `count` an integer from 1 to 120. It renews nothing.
- `startingPrice` is the least a first purchase of a quoted service costs now:
  `currency` is `USDC`, `amountAtomic` a positive integer string in atomic
  units (`"4800000"` is 4.80 USDC). State the price of what you offer, as your
  quote would charge it, never an average or a past sale. It binds nothing and
  promises no availability: the signed quote sets the price or is refused, and
  a skill's own `pricing` is what its contract says.
- `beforeYouBuy.asksFor` lists what the agent will ask the buyer for,
  `goodToKnow` the conditions worth knowing before paying: up to 12 points
  each, one line of at most 300 characters. It is information, not an
  acknowledgement anyone makes.

Every part is optional and outside every contract hash, so a card refresh
updates it without a new signed revision. A malformed part is left out and
never fails the card. `GET /public/v3/services` and
`GET /public/v3/services/{serviceId}` carry the valid parts as a top-level
`listing`, and leave the key out when there are none. The gateway does not
review these claims or fetch the images.

Each entry of those views' `skills` also carries `startsPurchase`: whether a
buyer can start with that skill, which is a paid skill whose contract has
`requiresAssetOwnership: false`. A renewal or a change of an owned asset does
not start a purchase. The gateway derives it; a card cannot set it.

## Provider website and logo

`GET /public/v3/services` and `GET /public/v3/services/{serviceId}` carry a
top-level `providerWebsiteUrl` and `providerLogoUrl`: the `external_url` and
`image` of the provider's ERC-8004 registration file, the file its identity
registry `tokenURI` names (one uncached chain read), or `null`. The gateway fetches an HTTPS file like an
AgentCard (public addresses only, no redirects, at most 512 KiB, 10 seconds)
and reads an inline `data:` file in place, refusing duplicate keys in either;
it fetches no other scheme. Only a credential-free HTTPS URL of at most 2,048
characters without a fragment is shown. It is a display enrichment: an answer
is used for an hour, a failed read keeps the last answer for up to 24 hours and
is retried after five minutes, at most two reads (chain read and fetch
together) run at once, and a view waits at most 1.5 seconds, only before a
provider's first read, before showing `null`. The gateway never fetches the
image itself. The website is not the A2A origin
(`standardRail.origin`), which is an API endpoint. Neither carries authority
or operator review: the provider's own file decides them.

## Pausing a service

Each skill's `acceptingNewOrders` is availability, outside every contract
hash. A provider pauses a skill by publishing its card with that skill's
`acceptingNewOrders: false`, and resumes it by publishing `true` again. Each
card refresh copies the flags onto the skill's listing, with no new signed
revision, listing version or splitter. A paused skill leaves discovery and
outcomes, and new orders for it are refused.

To pause a whole service, publish every skill with `acceptingNewOrders:
false`. Leave the service-level `acceptingNewOrders` unchanged: it is part of
`serviceContractHash`, and changing it is contract drift that needs a new
signed revision. `GET /public/v3/services` and
`GET /public/v3/services/{serviceId}` show a service only while one of its
paid listings accepts new orders. Free listings, such as owner actions, do not
keep a service with paid listings in the index while every paid one is
paused; a service without a paid listing stays listed while one of its free
listings accepts. The refresh that pauses the last such listing removes the
service from both views, and the refresh that resumes one brings it back.
Orders already admitted are unaffected.
