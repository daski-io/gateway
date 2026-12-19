-- The OFAC SDN lists the gateway screened against (docs/sanctions-screening.md).
-- One row per distinct document OFAC served, keyed by its sha256. addresses
-- holds every EVM address the document names, lowercase. fetched_at is the
-- last time the document was downloaded and checked, verified_at the last
-- time OFAC was seen serving it. The row with the newest publish date is the
-- list a starting instance screens with, before it reaches OFAC itself.
-- Only the candidate runtime reads or writes this table: the previous runtime
-- never touches it, so no incumbent role needs a grant here, and the
-- candidate's runtime role receives one with every other standard_ table at
-- start-up.
CREATE TABLE standard_sanctions_lists (
  source TEXT NOT NULL CHECK (source = 'ofac-sdn'),
  content_sha256 BYTEA NOT NULL CHECK (octet_length(content_sha256) = 32),
  publish_date DATE NOT NULL,
  record_count INTEGER NOT NULL CHECK (record_count > 0),
  publication TEXT CHECK (publication IS NULL OR publication ~ '^https://'),
  addresses TEXT[] NOT NULL CHECK (cardinality(addresses) > 0),
  fetched_at TIMESTAMPTZ NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (source, content_sha256),
  CHECK (verified_at >= fetched_at)
);
CREATE INDEX standard_sanctions_lists_verified ON standard_sanctions_lists (source, verified_at DESC);
