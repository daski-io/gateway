# Sanctions screening

Before any money moves, the gateway screens every account of a purchase: the
payer, the provider's authority and attestation keys, its payee, Daski's
commission receiver, the listing's splitter and any provider-controlled
wallets. An owner swap screens its new payer. An account is refused when
either source below names it.

1. **The OFAC SDN list.** The US Treasury's list of Specially Designated
   Nationals, read from OFAC's Sanctions List Service (`SDN.XML`). The gateway
   keeps every identifier whose type starts with `Digital Currency Address`
   and whose number is a 20-byte hex address, whatever the currency label.
2. **The on-chain oracle** named in each listing's `screeningPolicy`, with its
   pinned runtime code hash. Chainalysis stopped updating its sanctions oracle
   after March 18, 2026 and no longer supports it, so it misses designations
   made since. On December 18, 2026, 45 of the 127 EVM addresses on the SDN
   list read as not sanctioned on the Base oracle. The oracle stays a second
   source: it never makes screening looser.

A listed account is refused with `SANCTIONS_ADDRESS_REJECTED` (an owner swap
answers `403 NEW_PAYER_SANCTIONED`). A list that cannot be trusted refuses like
an oracle outage: the purchase attempt fails before anything settles and
recovery screens its claimed authorization again; an owner swap answers the
retryable `503 SCREENING_UNAVAILABLE`.

## Keeping the list

- **Stored.** Each distinct document OFAC served is kept in
  `standard_sanctions_lists` with its sha256, publish date, record count,
  addresses, and when it was last downloaded and last confirmed. A starting
  instance screens with the stored list of the newest publish date; while that
  list is within the maximum age, a restart does not wait for OFAC.
- **Loaded before serving.** At start-up the gateway loads a usable list before
  `/health/live` answers, within 150 seconds of the process starting (at least
  10 seconds), since migrations take from the same health check window. With
  no list at all, stored or downloaded (a first deployment that cannot reach
  OFAC), the gateway refuses to start: the deployment fails and the one serving
  keeps selling.
- **Refreshed.** Hourly (`STANDARD_RAIL_SANCTIONS_LIST_REFRESH_MS`, at most a
  day) the gateway asks OFAC's export where the current publication is. When it
  redirects to the publication already held, the list is confirmed without a
  download, for at most a day: an unchanged publication is downloaded and
  checked again daily. Otherwise the new document is downloaded, checked and
  stored. While the list is missing or stale, OFAC is tried every minute.
- **Checked.** A document must close its root element, carry a publish date,
  hold exactly as many entries as its record count says, have every digital
  currency identifier it declares readable, and name at least one EVM address.
  One older than the list held is refused. A refused or failed download leaves
  the held list in place. Redirects must stay on HTTPS. Removals OFAC publishes
  apply; a list that drops over a fifth of the held addresses is logged as an
  error.
- **Trusted for a bounded time.** A list OFAC has not confirmed for over a day
  is reported as `aging` and logged as an error at each failed refresh; it is
  still used. One not confirmed within `STANDARD_RAIL_SANCTIONS_LIST_MAX_AGE_MS`
  (seven days by default, one hour to fourteen days, above the refresh
  interval) is `stale` and not trusted: screening refuses until OFAC is reached
  again.

`/health/ready` reports the list under `screening.sanctionsList` (state,
publish date, last confirmation, age, address count) and
`dependencies.sanctionsList`. It is read live on every request: a stale or
missing list makes the gateway unready at once.

## Not covered here

- The listing's published `screeningPolicy` still names the oracle and its
  code hash, which the gateway still checks. Screening is stricter than the
  policy states, never looser.
- Marketplace contracts screen on-chain against the oracle they were
  initialized with; this list does not reach them.
