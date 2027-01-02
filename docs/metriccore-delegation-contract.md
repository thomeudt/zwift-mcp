# MetricCore delegation contract required by MCP

This documents the MetricCore API contract implemented by the local
`repify` and `zwift-mcp` changes. It is not evidence that a production
MetricCore deployment is configured or has been verified. Do not enable the
flow in production until its resource, scopes, routes, and response shapes have
been verified in the target deployment.

## OIDC resource access

Register MetricCore as an API resource in the OIDC provider. Its exact resource
identifier must equal `METRICCORE_RESOURCE_URI` (default
`https://metriccore.cloudfleet.de/api`). The provider's discovery document must
advertise an HTTPS authorization endpoint, token endpoint, and `jwks_uri`, with
an `issuer` exactly equal to `OIDC_ISSUER`.

The MCP authorization-code request uses PKCE S256 and includes:

- `scope=openid offline_access groups` plus the configured `METRICCORE_SCOPES`
  (default `metriccore:read metriccore:write intervals:read intervals:write`);
- `resource=<METRICCORE_RESOURCE_URI>` per RFC 8707;
- a one-time `state` and `nonce`.

The permission split is `metriccore:read` for MetricCore reads,
`metriccore:write` for actuals/plans/Planner writes, `intervals:read` for
Intervals profile/event/activity reads, and `intervals:write` for workout
schedule/delete and FTP changes. MetricCore must enforce the corresponding
scope on each route; do not treat the mere presence of a valid bearer token as
permission for every method.
`health:read` is a separate, optional grant for aggregate health observations
in coaching context. It is not in the default scope list, and this MCP has no
health write operation.

The token and refresh-token requests repeat the same resource. The OIDC ID token
is validated for exact issuer, client audience, expiry, issued-at, subject,
and nonce (authorization-code response). Email is optional and is not an
authorization condition in OIDC mode. MCP preserves the exact upstream issuer
and subject separately and derives its internal account key from that pair.
The ID token is used only to establish the MCP account. The separate OIDC
access token is sent to MetricCore as a bearer token. MCP never uses an ID token
as an API bearer and never sends an identity or user-id header.
For OIDC authorization-code and refresh responses, `scope` must be present and
explicitly include `groups` and every configured `METRICCORE_SCOPES` value. An
omitted or partial grant is rejected before caching the access token or
persisting a refresh token. Extra granted scopes are ignored; MetricCore still
enforces the minimum required scope on each operation.

MetricCore must validate the incoming access token's signature against the
configured OIDC issuer's JWKS, issuer, exact MetricCore resource audience,
expiry, and scopes, and require a signed group claim matching MetricCore's
invite-only group allowlist. Resolve the MetricCore account from the trusted
external `(iss, sub)` pair; do not accept user identity from request headers or body.
Every operation below must be scoped to that resolved account. Do not accept
provider tokens for another resource or fall back to a service-wide identity.

MCP caches the MetricCore-audience access token in process memory until shortly
before expiry. It stores only the refresh token persistently, encrypted with
`TOKEN_ENC_KEY`, and refreshes it with the same resource and scopes. Neither
token is returned to MCP tools or written to application logs. The MCP's own
OAuth transport token remains separately audience-bound to `<BASE>/mcp`.

Google remains available as a transitional login option, but Google does not
issue access tokens for this MetricCore resource. That configuration can
authenticate an MCP connector but fails closed on MetricCore API operations.
Only that transitional Google mode requires `ALLOWED_EMAILS`. No ID-token
forwarding or signed-assertion fallback is implemented.

The MetricCore routes and scope checks in this contract are implemented in the
local backend. The MCP delegates to those routes and does not use a global
Intervals identity or credential. Production compatibility and end-to-end
behavior remain unverified until deployed and tested with the configured OIDC
provider, MCP client, and at least two independent users.

## Intervals configuration and proxy

Intervals credentials and athlete selection belong to the authenticated
MetricCore account. Keep the API key in MetricCore's per-user secret storage.
MCP configuration must not contain a global Intervals key, athlete ID, or
fallback. MetricCore proxy handlers must use the linked user's credentials,
enforce ownership for each operation, and never return credentials in response
bodies or errors.

Before each proxy operation MCP calls:

```http
GET /api/integrations/intervals/config
Authorization: Bearer <MetricCore-resource access token>
```

Return a sanitized object `{ "connected": true }`; `athlete_id` and
`workout_type` may be included for backend diagnostics/configuration, but MCP
does not expose them. A disconnected account returns
`{ "connected": false }`, which MCP converts to a safe public error. Do not
include API keys or other secrets in this response; MCP rejects unexpected
fields.

The proxy operations called after the config check are:

- `GET /api/integrations/intervals/profile` returns `{ "profile": Profile }`.
  `Profile` contains `id`, positive `ftp`, nullable `weight`, and optional
  `indoor_ftp`, `power_zones`, `power_zone_names`, and `hr_zones`.
- `GET /api/integrations/intervals/events?from=DATE&to=DATE` returns
  `{ "items": Event[] }`.
- `POST /api/integrations/intervals/events` accepts
  `{ "uid": string, "date": "YYYY-MM-DD", "name": string, "zwo_xml": string }`
  and returns `{ "id": number }`. MetricCore selects the event type from the
  authenticated user's Intervals configuration.
- `GET /api/integrations/intervals/events/{id}` returns `{ "event": Event }`.
- `DELETE /api/integrations/intervals/events/{id}` returns
  `{ "deleted": true }`.
- `GET /api/integrations/intervals/activities?from=DATE&to=DATE[&type=TYPE]`
  returns `{ "items": Activity[] }`.
- `GET /api/integrations/intervals/activities/{id}` returns
  `{ "activity": Activity }`.
- `GET /api/integrations/intervals/activities/{id}/laps` returns
  `{ "items": Lap[] }`.
- `GET /api/integrations/intervals/activities/{id}/streams?types=CSV&stride=N`
  returns `{ "items": [{ "type": string, "data": number[] }] }`. Null samples
  are allowed in `data`.
- `GET /api/integrations/intervals/training-load?from=DATE&to=DATE` returns
  `{ "items": [{ "id": "YYYY-MM-DD", "ctl": number|null, "atl": number|null }] }`.
- `PUT /api/integrations/intervals/profile/ftp` accepts `{ "ftp": number }`
  and returns `{ "updated": true }`.

`Event`, `Activity`, `Profile`, and `Lap` fields are the normalized Intervals
fields validated by `src/adapters/intervals.ts`; extra backend fields are
ignored by MCP.

## Coaching health observations

The additive v1.1 provider section can also contain backend-derived `recovery`,
`sleep`, `activity`, `body_composition`, `baselines`, `trends` (at most 28 daily
points) and `data_quality`. The existing daily items and six legacy measurements
remain unchanged. MCP validates fixed field names, units, nullable missing
values and reference/quality metadata, strips raw and unallowlisted fields, and
never calculates a second baseline or activity total. The same `health:read`,
current-reference and independent coaching-sharing gates apply.

`get_coaching_context` returns `daily_series` first: one date-ordered row per
requested day, up to 90 days, with subjective reports and authorized health
aggregates aligned by date. Missing values stay null. The default
`health_detail: "summary"` includes the series, latest night, today's activity
so far, usual ranges and data quality; `health_detail: "full"` adds health
sources, daily items and trends. Health columns are removed unless the caller
has the current-date health sharing and `health:read` gates. Older MetricCore
servers without `daily_series` remain supported. Invalid series data is omitted
without discarding the rest of the context, and reported in `data_quality`.
Unknown health-field names are reported in `data_quality.ignored_health_fields`
without forwarding their values.

The table adds Intervals `ride_load` when activity data is available. Potential
duplicate rides are collapsed if their starts are within two minutes and their
moving durations differ by no more than the greater of 60 seconds or 2%; the
date is marked in the series and `data_quality.duplicate_ride_dates`. Missing
or ambiguous timestamps make the daily load unknown. A failed Intervals request
leaves `ride_load` null.

References use prior 7/14/28 local days, excluding today, with explicit minimum
coverage and median/MAD. Wrist temperature is not core temperature; HRV is SDNN.
Partial activity exposes recorded intervals, not a claim of low activity or an
exact whole-day total. Keep cycling, strength, recovery and lifestyle separate;
do not add overlapping activity/training energy, create a readiness score or
issue automatic training clearance. Individual sleep goals are configured in
MetricCore, not inferred by MCP.

Compare subjective reports with measurements without preferring one when they
disagree. Describe patterns only after about 14 shared days and state the
number of days; association is not causation. Sleep stages and individual
nights are rough estimates and alone are not a reason to change training.
Active energy includes training and must not be added to training load.

Deploy the approved backend first, then MCP. No production identity settings or
deployment are changed by this increment; existing tokens without `health:read`
continue to receive no health section.

Health observations are an optional additive section in
`GET /api/training/coaching-context`, not a second API request. MetricCore must
return it only for a valid delegated token with `health:read`, enabled
per-account health sharing, and a current reference date. Historical references
omit the section. The user must separately grant provider/source consent and
complete synchronization in MetricCore. MCP must not infer consent from an
absent section.
The currently referenced MetricCore OpenAPI document does not yet describe
this optional response section; verify the deployed backend against this
contract before enabling the scope for users.

MCP validates and forwards only the allowlisted derived contract in
`src/engine/healthContext.ts`: daily SDNN HRV, resting heart rate, respiratory
rate, body mass, and sleep windows with units, aggregation method, observation
count, source metadata, timestamps, coverage, missing, and stale indicators.
Calendar-day and overnight sleep are separate windows and must not be summed.
Raw observations, external IDs, sync epochs, and arbitrary provider fields are
not part of the MCP response. An invalid optional health section is discarded
without dropping otherwise valid coaching context. Missing measurements remain
unknown rather than becoming zero, and this data does not establish a medical
diagnosis.

Adding `health:read` requires a new user authorization/refresh-token grant.
Operators must rebuild or restart MCP after changing `METRICCORE_SCOPES` and
have users reauthorize; deleting the MCP database is not required.

All routes return JSON objects, including successful deletes. Errors must not
include credentials. `404` for an unlinked integration should not silently
select a global account.

## Actual-set RIR bounds

The optional `rir_at_least` boolean belongs only to actual v2 sets and requires
a numeric `rir`. True means a lower bound: `rir: 4` is displayed as `RIR 4+`,
not an exact value or an automatic progression signal. Missing RIR is unknown.
False and absence are preserved without inventing a flag for older servers.

On `save_actuals_v2`, unrelated edits preserve the existing flag. When RIR
changes, copied flags are removed unless the user explicitly supplied the new
flag and the set ID is included in `explicit_rir_flag_set_ids`. MCP rereads
the current day and checks its revision when a submitted flag may need this
comparison. MetricCore must persist the resulting full-day snapshot unchanged;
the updated MetricCore backend and this MCP version must both be deployed before
the Watch app first records bounded RIR.

## Planner record system of record

Planner FTP settings, generated workout documents, and scheduled-workout
metadata are persisted in MetricCore rather than MCP SQLite. The expected
routes are:

- `GET /api/planner/ftp` returns positive `reference_ftp` and `working_ftp`
  values, or `null` for either value before initialization.
- `PUT /api/planner/ftp` accepts both positive FTP values and returns the saved
  values.
- `PUT /api/planner/workouts/{workout_id}` accepts
  `{ "workout_id": string, "original": Workout, "xml": string }` and returns
  `{ "workout_id": string }`.
- `GET /api/planner/workouts/{workout_id}` returns that same workout object.
- `GET /api/planner/scheduled-workouts?from=DATE&to=DATE` returns
  `{ "items": [{ "uid": string, "date": "YYYY-MM-DD", "workout_id": string, "event_id": number }] }`.
- `PUT /api/planner/scheduled-workouts/{uid}` accepts that schedule record and
  returns `{ "saved": true }`.
- `DELETE /api/planner/scheduled-workouts/{event_id}` returns
  `{ "deleted": true }`.

These routes are implemented as account-scoped operations; MetricCore derives
the account from the validated resource token, not request-supplied user IDs.
MCP workout IDs and UIDs are stable, opaque identifiers and are not global
cross-user capabilities.

No migration has been run against a persistent SQLite database. Legacy
`ftp`, `plans`, and `workout:*` rows are left untouched and are no longer read
or written by MCP. Do not automatically import them: any future migration
should export from a disposable copy, verify ownership and payloads, and be
tested against a temporary database before production rollout.

An automatic import is not safe with the identity data available to this MCP.
Legacy row namespaces are keyed by the old provider-specific `sub`; the new
key is derived from the exact OIDC `(iss, sub)` pair. There is no reliable,
general mapping from old Google subjects to Pocket ID subjects, and a guessed
mapping could attach FTP settings, workouts, or future schedule metadata to the
wrong person. Existing workout rows may also reference historical Intervals
event IDs that cannot be proven to belong to the newly linked account.

If legacy data must be retained, use a separately approved, per-account
migration: back up the database consistently (including WAL), restore a copy
into an isolated temporary environment, produce a read-only inventory of row
counts and record identifiers, and have an authenticated administrator
explicitly verify the old identity-to-new `(iss, sub)` mapping and Intervals
ownership. Export only that account's `ftp`, `plans`, and `workout:<old-sub>`
records; validate each payload and schedule reference; import via the
account-scoped MetricCore APIs with idempotency keys; then compare counts and
content hashes and exercise rollback on the temporary environment. Keep the
original backup unchanged until each owner verifies the migrated records.
Without that explicit identity/ownership verification and a tested import
contract, leave the records untouched and do not import them.

## Verification gates

Before enabling this flow in production:

1. Register the exact MetricCore resource URI and named scopes at the OIDC
   provider, and verify resource-bound access tokens and refresh behavior.
2. Deploy and test the implemented MetricCore signature/issuer/audience/expiry/
   scope validation and `(iss, sub)` account resolution.
3. Contract-test the implemented Intervals proxy and planner endpoints above.
   Verify per-user secret isolation, redaction, disconnected-account handling,
   and writes against a disposable MetricCore environment.
4. Configure `AUTH_PROVIDER=oidc`, check the MCP OAuth metadata and redirect
   registration, and test end-to-end before retiring the transitional Google
   option.
