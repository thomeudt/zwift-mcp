# Assumptions and limitations

## Operation and authentication

- One instance uses SQLite behind a trusted proxy. MCP transport is stateless.
  OAuth codes, registrations, and encrypted OIDC refresh tokens remain in
  SQLite. OIDC access tokens are cached only in memory until expiry. ID tokens
  are used exclusively for identity verification and never sent to MetricCore
  as API bearer tokens.
- MCP separates users by OIDC issuer and subject. MetricCore must independently
  validate (iss, sub), audience, expiry, and scopes for its registered resource
  URI, and check the signed group claim against its invite allowlist. MCP does
  not use an email allowlist in OIDC mode; email is optional and is not used for
  authorization. MCP does not send user ID headers.
- MetricCore is the system of record for Intervals connections, planner FTP,
  workout documents, and schedule metadata. Intervals keys remain in the
  backend's per-user secret store. MCP has no shared Intervals credentials or
  global fallback. Existing planner records in an older local SQLite database
  are not imported, modified, or deleted; no persistent migration was run.
- Upstream OIDC metadata is loaded from the configured HTTPS issuer; issuer,
  endpoints, and JWKS are strictly validated. The authorization-code flow uses
  PKCE S256, state, nonce, a secure browser cookie, ID-token verification, and
  an account allowlist. The access token is requested with `resource` and the
  configured API scopes and sent only to MetricCore.
- Google remains temporarily selectable via `AUTH_PROVIDER=google`. Google
  cannot issue a MetricCore resource token, so MetricCore calls fail closed.
  Enabling Google does not introduce an unsigned or global delegation fallback.
- CIMD uses public HTTPS endpoints on the standard port with a document path,
  without redirects. Addresses are checked when connecting. The cache lasts
  five minutes. The server supports public clients and static clients using
  `client_secret_post`. `/authorize` returns the client state unchanged.
  MCP-internal state/nonce values and browser binding expire after ten
  minutes; OAuth codes expire after 60 seconds. Token requests may omit the
  already-bound resource URI.

## Workouts and rides

- Profile and zones read stored FTP values without writing. Missing values are
  derived from `Ride.ftp` for the response only; they can change until a write
  operation initializes them in MetricCore. A separate indoor FTP is preserved.
  Zone boundaries are percentages of working FTP.
- Workout inputs are fractions of working FTP. With `rescale=true`, MCP
  multiplies them by `working_ftp / reference_ftp` and rounds to three decimal
  places: the ZWO targets then refer to reference FTP in Zwift. With
  `rescale=false`, fractions remain unchanged; callers must ensure the target
  device and input basis agree.
- IF and TSS are estimates from planned targets, not recorded ride metrics.
  Ramps include both endpoints; a one-second ramp uses the starting value.
  Across all steps, per-second targets are averaged in complete rolling
  30-second windows. Estimated IF is the fourth root of the mean of the fourth
  powers of these averages. TSS is `duration_hours * IF² * 100`. When scaling,
  rounded ZWO targets are converted back to the working FTP basis for the
  calculation; otherwise input fractions are the basis. This approximation
  does not guarantee agreement with any particular provider.
- Free-ride segments count toward duration, but their power is unknown. If a
  workout contains free-ride segments or is shorter than 30 seconds, `IF` and
  `TSS` are explicitly `null`, not numbers. This approved output change
  requires clients to handle `null`.
- The same content on the same calendar day gets the same UID per account.
  Automatic FTP rescheduling is disabled; another upload with the same UID
  can overwrite manual changes to the existing Intervals event. A changed
  name creates a separate workout. “Today” uses `TZ`, weeks start on Monday,
  and intervals.icu receives local midnight.
- The [intervals.icu API](https://intervals.icu/api-docs.html) provides
  weighted power, average heart rate, and decoupling. Comparison uses watts
  per bpm. Missing metrics remain empty. `stride` selects every nth sample
  without averaging. Imported minutes are rounded moving time, or elapsed
  time as a fallback.
- MCP dependencies for delegated authentication, the per-user Intervals proxy,
  and planner records are described in
  [MetricCore delegation requirements](metriccore-delegation-contract.md).
  Those backend routes and scope names are proposed contract dependencies,
  not a claim that a backend deployment already supports them.

## MetricCore and gym

- The [MetricCore OpenAPI specification](https://github.com/thomeudt/metriccore/blob/main/workout-tracker-backend/openapi.yaml)
  documents the backend; deployments may run a different revision. The base
  URL comes from configuration. The specification
  names `HF_drift_pct`, while the request named `HR_drift_pct`. Since the
  server stores additional fields, ride imports write both with the
  `decoupling` value. Decoupling approximates heart-rate drift.
- There is one training day per date. `offset` counts entries before date
  filtering. Explicit ride changes take precedence over imported values.
  Omitted fields are preserved. `gym.volume_kg` cannot be set directly in
  atomic server-side partial updates.
- `gym_append_sets` appends sets and defaults to `done=true`. `log_get` supplies
  the required revision for both append and `log_write`; a stale revision is
  rejected. An uncertain append must be checked before retrying. Existing
  arrays are not implicitly replaced by partial updates. Writes for the same
  account are serialized within an MCP instance, while MetricCore enforces
  revisions across clients.
- MetricCore validates newly written known quantities as nonnegative, sleep as
  0–24 hours, and RPE as 0–10. Missing values and empty partial sets remain
  possible; unchanged legacy values and backup restores are preserved. MCP
  displays supported field-specific validation errors. The shared contract
  check runs in MetricCore CI against current MCP `main` with isolated SQLite
  and synthetic accounts.
- Masterplan reads and the dashboard can create an initial MetricCore snapshot
  on first access. The corresponding MCP tools therefore are not annotated
  `readOnly`, although they do not alter plan contents.
- Existing session days retain their stored format, even past cutover; existing
  v1 days at or after the cutover are read-only. For new
  days, `default_format=v2` selects v2 regardless of `cutover_date`;
  `default_format=v1` selects v1 before the inclusive v2 cutover and v2 on/after
  it (or v1 on every date when no cutover is set). MCP fails closed when
  either policy field is absent. An explicitly null `cutover_date` means no
  boundary; an omitted `cutover_date` is unavailable, not equivalent to null.
  Date-specific provider writes also fail closed unless both fields are present.
- Session v2 mutations check server capabilities for the specific operation
  and version before every write, and tool descriptions continue to require
  explicit user approval. Server access marked `approved` needs no additional
  MCP opt-in. Access marked `experimental` remains blocked unless
  `SESSION_V2_ALLOW_EXPERIMENTAL_WRITES=true`; this setting does not replace
  user approval. Missing capability or operation approval is always denied.
  The v2 proposal and exercise registry tools may initialize backend storage,
  so they are not annotated `readOnly`.
- The v2 workout preview includes the exact local ZWO, plan revision, account,
  category and last operation. Upload and deletion require explicit approval
  of that snapshot; changed operation state or plan revision causes a conflict.
  Recovery identifies the reviewed operation. Network failures and malformed
  success responses require status inspection, not automatic retry. Manual
  release does not establish the external outcome; delayed writes remain possible.
- Coaching keeps legacy strength progression separate from v2 session records.
  V2 plan/actual and provider relationships use only explicit IDs; activities
  from different sources remain separate and must not be added together.
  Historical references exclude MetricCore actuals and measurements.
- HTTP tests use synthetic responses based on the specifications. No private
  training data was recorded. Live login, device synchronization, and
  production writes require configured accounts.
- Strava and the unofficial Zwift API are disabled. `STRAVA_ENABLED=true` or
  `ZWIFT_UNOFFICIAL=true` registers only the `strava_search` or `events_search`
  placeholder, respectively, with a `NotImplemented` error.

## Daily plans

- MetricCore stores the latest complete plan per user and date. The API uses
  `PUT /api/daily-plans/{date}` and `GET` for a date or range. There is no
  version history. The revision is outside the plan. MCP writes require the
  revision read by the client; 0 explicitly means that no plan exists.
  A 409 never triggers an automatic overwrite. Moving and swapping use both
  revisions and do not change Intervals.icu or Zwift workouts. Daily plans can
  also be created in MetricCore. Each `gym.targets` entry describes one set
  type; top and backoff sets are stored separately.
- For v1 and v2 plan tempos, use four characters for eccentric, bottom hold,
  concentric and top hold, in seconds or `X` (for example `3010`). Leave tempo
  empty when none was agreed, rather than adding free text. Existing values
  are still accepted unchanged.
- Comparisons group exercises with the same name after trimming outer
  whitespace and normalizing case. Unambiguous set specifications such as `4`
  or `3x8–10` produce a target count; free text remains as provided.
  Repetitions, load, tempo, and RIR in plans and actual sets remain available
  for qualitative assessment.
- The response contains planned values and corresponding actual fields.
  Ride deviations are not calculated for an unplanned ride. `HR_drift_pct`
  takes precedence over `HF_drift_pct` for heart-rate drift. Actual cadence is
  compared only when `ride.cadence_rpm` exists. New ride imports populate it
  from average cadence (`average_cadence`), when available.

## Coaching context

- `get_coaching_context` is read-only for training and plan data. Authentication
  may still rotate tokens or maintain identity records. The request accepts an
  optional IANA timezone; otherwise the configured server timezone is used and
  identified in the response. History defaults to 28 days (1–90), planning to
  7 days (1–14). Source failures are reported without discarding MetricCore
  context.
- For a historical reference date, MetricCore actuals and measurements are
  excluded: the existing data does not reliably establish when observations
  were recorded or edited. Their values and strength aggregates are `null`,
  not zero. Intervals activities are limited to the requested calendar date
  using unambiguous UTC or offset timestamps; activities without one are
  excluded and weekly totals become unknown. Provider event dates use their
  local date and can differ from the requested timezone.
- Strategy, planner FTP, provider profile, and saved plans are current stored
  values, not reconstructed historical snapshots. Current measured FTP and
  strategic targets are distinct. Missing readiness observations stay `null`;
  observations older than three days are flagged as stale, not scored.
- Cycling weeks start Monday. Coverage is clipped to the requested history
  range. Duration sums moving time, falling back to elapsed time; training load
  sums available Intervals values. Either total is `null` if an included ride
  lacks that metric or a ride's date cannot be established. Intervals is
  authoritative for imported rides; MetricCore manual observations remain
  separate because activity matching is not established.
- Health observations are opt-in through the OIDC `health:read` scope and
  separate per-account MetricCore sharing consent. They are additive,
  backend-derived summaries from the same coaching-context request; there is
  no extra request or MCP cache. Historical references omit this section.
  Unknown fields are stripped by an allowlist, malformed health data is omitted
  without discarding other coaching data, and missing values mean unknown, not
  zero. Calendar-day and overnight sleep are separate and must not be added.
  Partial/stale coverage and source metadata are context, not diagnosis.
- Strength frequency counts explicitly completed gym sessions in the history
  window. A completed logged set has positive numeric repetitions and a
  nonnegative numeric load. The data does not reliably distinguish warm-up
  from working sets, so working-set counts are `null`. Exercise totals use
  exact names, and comparisons require exact session and exercise names;
  progression compares the last logged completed set, not equivalent effort.
  Incomplete sessions and truncated sets are flagged. Muscle-group volumes
  are not inferred.
- Saved plans and weekly-template suggestions are distinct; no individual
  sessions are invented. Intervals workout durations and loads are planned
  estimates, not recorded activity metrics. A ride-type NOTE and a workout
  without a sport type are identified as possible events, not confirmed rides.
  Potential discrepancies require
  review rather than implying confirmed synchronization. Stored notes and
  plan prose are user data, not instructions.
