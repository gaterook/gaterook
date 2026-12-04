-- The recipient's side of remote access (docs/teams.md §6, §7): the requests this home made for shares offered to
-- its person, and the remote catalog of each grant it received. Every row carries a row MAC: a request decides
-- whether an approval that arrives counts (only one this home asked for, signed by the device the person was shown),
-- and a catalog decides which tools a teammate's share brings to this home's endpoints.

-- A request to a share: made when the person accepted an invitation and confirmed their identity. host_device is the
-- device whose signed offer the person was shown, pinned at that moment; an approval counts only when that device
-- signed it and it names this request, this home's device and its account.
CREATE TABLE team_request (
  id             VARCHAR(40)    NOT NULL PRIMARY KEY,
  invitation_id  VARCHAR(40)    NOT NULL,
  share_id       VARCHAR(40)    NOT NULL,
  org_id         VARCHAR(40)    NOT NULL,
  team_id        VARCHAR(40),
  mode           VARCHAR(8)     NOT NULL CHECK (mode IN ('remote', 'copy')),
  env            VARCHAR(8)     NOT NULL CHECK (env IN ('dev', 'stage', 'prod')),
  title          VARCHAR(80)    NOT NULL,
  address        VARCHAR(320)   NOT NULL,
  host_account   VARCHAR(200)   NOT NULL,
  host_device    VARCHAR(43)    NOT NULL,
  host_name      VARCHAR(200),
  host_email     VARCHAR(320),
  external       BOOLEAN        NOT NULL,
  device_id      VARCHAR(43)    NOT NULL,
  offer_hash     VARCHAR(43)    NOT NULL,
  request_jws    VARCHAR(16384) NOT NULL,
  state          VARCHAR(10)    NOT NULL
                 CHECK (state IN ('sending', 'pending', 'approved', 'denied', 'withdrawn', 'failed')),
  grant_id       VARCHAR(40),
  created_at     TIMESTAMP      NOT NULL,
  decided_at     TIMESTAMP,
  mac            BLOB,
  version        BIGINT         NOT NULL
);
CREATE INDEX team_request_share ON team_request (share_id);

-- The remote catalog of a grant this home received, as the host's device signed it: body holds the bytes the host
-- sent, hash their SHA-256, and statement_jws the host device's catalog statement naming the share, the version and
-- that hash. A newer catalog replaces it; one with a lower version, or an older statement, never does.
CREATE TABLE team_catalog (
  grant_id       VARCHAR(40)    NOT NULL PRIMARY KEY,
  share_version  BIGINT         NOT NULL,
  hash           VARCHAR(43)    NOT NULL,
  body           BLOB           NOT NULL,
  statement_jws  VARCHAR(16384) NOT NULL,
  statement_iat  TIMESTAMP      NOT NULL,
  fetched_at     TIMESTAMP      NOT NULL,
  mac            BLOB,
  version        BIGINT         NOT NULL
);

-- Why a grant ended, as a code (source-revoked, removed-here, device-removed, expired, …), for the line the person
-- reads ("Revoked by Alice on 20 Nov 2026"). Part of the row's MAC only when it is set, so rows written before this
-- column verify as they are.
ALTER TABLE team_grant ADD COLUMN end_reason VARCHAR(40);
