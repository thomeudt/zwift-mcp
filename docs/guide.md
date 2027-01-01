# Zwift MCP guide

Return to the [project overview](../README.md) for a shorter introduction.

The shared reliability and data integrity plan is maintained in
[MetricCore's roadmap](https://github.com/thomeudt/metriccore/blob/main/docs/ROADMAP.md).

Connect Claude, ChatGPT, and Grok to your training over Streamable HTTP. Build Zwift
workouts, schedule them via Intervals.icu, and manage rides, strength training,
and daily records in MetricCore. The tools enabled by default are available at
`https://<your-domain>/mcp`.

## Setup

1. Use Node.js 24 and npm. Copy `.env.example` to `.env` and restrict access with
   `chmod 600 .env`. Set `PUBLIC_BASE_URL` to a public HTTPS origin without a
   trailing slash or path. The instructions below refer to this origin as `<BASE>`.
2. Run `openssl rand -base64 32` to generate `TOKEN_ENC_KEY`. Store it separately
   from the SQLite backup. The key protects OIDC refresh tokens and the generated
   signing key. Leave `JWT_SIGNING_KEY` empty to use a
   persistent ES256 key pair, or supply a separate random Base64 key of at least
   32 bytes to use HS256.
3. Configure an OIDC provider and set `AUTH_PROVIDER=oidc`, `OIDC_ISSUER`,
   `OIDC_CLIENT_ID`, and `OIDC_CLIENT_SECRET`. Register `<BASE>/oauth/callback`
   as the redirect URI. The provider must support authorization code + PKCE,
   `offline_access`, refresh tokens, and RFC 8707 `resource` authorization.
   The MCP requests the `groups` scope with its MetricCore permissions.
   OIDC access is invite-only through MetricCore's allowlisted, signed group
   claim; `ALLOWED_EMAILS` is not used in OIDC mode.
4. Register MetricCore as an API resource in the OIDC provider. Set
   `METRICCORE_RESOURCE_URI` to the exact registered resource identifier
   (default: `https://metriccore.cloudfleet.de/api`) and configure the scopes
   listed in `METRICCORE_SCOPES`. The default scopes are
   `metriccore:read metriccore:write intervals:read intervals:write`.
   Health observations are opt-in: append `health:read` to
   `METRICCORE_SCOPES` only if you want them available in coaching context.
   Do not grant `health:write`; this MCP only reads backend-derived summaries.
   Pocket ID documents this user-delegated API pattern in its
   [API guide](https://pocket-id.org/docs/guides/apis).
5. Connect each user's Intervals account in MetricCore. The Intervals API key
   and athlete mapping stay in MetricCore; MCP has no global Intervals
   credential or fallback. MetricCore must proxy Intervals operations and
   authorize them from the delegated token. See the proposed endpoint and
   token contract in [MetricCore delegation requirements](metriccore-delegation-contract.md).
   For health observations, each user must also enable health sharing in
   MetricCore and synchronize a supported health source. After changing scopes,
   rebuild/restart MCP and reauthorize the connector so its access and refresh
   grants include `health:read`; do not delete the MCP database to do this.
6. Google remains as a transitional identity option using
   `AUTH_PROVIDER=google`, `GOOGLE_CLIENT_ID`, and `GOOGLE_CLIENT_SECRET`, with
   `<BASE>/oauth/google/callback` registered and `ALLOWED_EMAILS` configured.
   Google does not issue MetricCore-resource access tokens, so this option is
   fail-closed for MetricCore operations; do not remove it until production
   migration and verification are complete. MCP never uses an OIDC ID token as an API token.
   See [assumptions and limitations](ASSUMPTIONS.md).

## Run locally

```sh
npm ci
npm run check
npm run build
npm start
```

Run `npm run build` before `npm run dev` to generate the MCP App resource;
rebuild after changing the app. `npm run dev` starts the TypeScript watcher. `npm run check` runs ESLint with
zero warnings allowed, Prettier, the TypeScript checker, and Vitest. The
integration test needs a temporary loopback port. Use `npm run lint:fix` and
`npm run format` to apply automatic fixes.

## Proxmox with Docker Compose

Use a Linux VM with Docker and Compose. For one user, start with 2 vCPUs,
2 GiB of RAM, and 16 GiB of disk space. Build on the VM so the native SQLite
module matches the guest architecture.

Copy the project files from the repository root to the VM. Set the SSH target
to an account with Docker access. The command excludes your local `.env`.
Note the output of `git rev-parse --short HEAD` on the source checkout for the
build command below.

```sh
TARGET=user@vm
ssh "$TARGET" 'mkdir -p ~/zwift-mcp'
tar -cf - .dockerignore .npmrc .env.example Dockerfile compose.yaml package.json package-lock.json tsconfig*.json src |
  ssh "$TARGET" 'tar -xf - -C ~/zwift-mcp'
```

Set up `.env` as described above. Run these commands on the VM to create the
file if one does not already exist.

```sh
cd ~/zwift-mcp
umask 077
test -e .env || cp .env.example .env
```

The default `BIND_ADDRESS=127.0.0.1` works with a proxy or tunnel on the same VM.
For a separate proxy, set `BIND_ADDRESS` in `.env` to the VM's fixed LAN IP.
Permit access to `HOST_PORT` (8080 by default) in the Proxmox firewall only from
the proxy's IP. Keep the HTTP port private. Compose uses port 8080 inside the
container and stores SQLite in a named volume mounted at `/app/data`.

Start the service after configuring `.env`. To update it, copy the new project
files to the VM and run the same commands.

```sh
docker compose config --quiet
BUILD_COMMIT=abc1234 docker compose up -d --build --wait
docker compose ps
docker compose logs --tail 30
```

Replace `abc1234` with the short commit hash noted above. Without a build
argument, the startup log records the commit as `unknown`.

The health check requests `/healthz`, which returns an empty 200 response.
Back up the volume and keys separately. `docker compose down` retains the volume. Adding
`--volumes` deletes the stored data.

## Docker and HTTPS

```sh
docker build --build-arg BUILD_COMMIT="$(git rev-parse --short HEAD)" -t zwift-mcp:local .
docker run -d --name zwift-mcp --restart unless-stopped \
  --env-file .env -p 127.0.0.1:8080:8080 \
  -v zwift-mcp-data:/app/data zwift-mcp:local
```

These commands use the default port and `DB_PATH=./data/zwift-mcp.sqlite`.
The container runs as the `node` user. If you use a bind mount, give that user
write access to the data directory. Take a consistent SQLite backup that
accounts for the write-ahead log (WAL) and protect it as health data.
For coordinated backup, restore, key retention, and recovery verification, use
the [MetricCore rollout and recovery guide](https://github.com/thomeudt/metriccore/blob/main/docs/identity-and-integrations-rollout.md#backups-and-wal-safe-restore-point).
`npm test -- test/backupRestore.test.ts` exercises a synthetic isolated WAL
snapshot and encrypted-record restore, not a production backup.

Run one instance behind a TLS reverse proxy. Forward **all paths**, including
`/.well-known/`, `/register`, `/authorize`, `/oauth/callback`,
`/oauth/google/callback`, and `/token`.
Configure the proxy to overwrite incoming forwarding headers and pass through
`Authorization`, `Origin`, and cookies. Keep query strings, headers, and request
bodies out of access logs. This Caddyfile example runs on the Docker host.

All `/mcp` requests, including failed authentication, are
limited to 120 per minute per client IP before authentication. Excess requests
receive HTTP 429 with `Retry-After`. Limits are local to each server process;
shared client IPs share a quota. Restrict direct access to the server and use
exactly one trusted proxy hop so clients cannot supply their own IP via
forwarded headers. For multiple instances, enforce a shared limit at the proxy.

```caddyfile
zwift-mcp.example.de {
    reverse_proxy 127.0.0.1:8080
}
```

Run `curl -i https://zwift-mcp.example.de/mcp` to check for a `401` response
with a `WWW-Authenticate` header. The metadata at
`/.well-known/oauth-authorization-server` should report the public HTTPS issuer.
Use POST for authenticated MCP requests. The transport is stateless and has no
separate SSE connection over GET.

## Connect Claude and ChatGPT

- **Claude.** Go to Settings → Connectors → Custom Connector. Enter `<BASE>/mcp`,
  select OAuth, and use Claude's OAuth client (CIMD) or automatic registration
  (DCR). Connect and sign in with an allowed OIDC account. [Claude setup guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
- **ChatGPT.** Enable developer mode if required by your workspace. Create a
  custom app under Apps or Connectors with `<BASE>/mcp` and OAuth. Use CIMD or DCR,
  finish OIDC sign-in, and enable the app in chat. Write access depends on
  your plan and workspace permissions. [ChatGPT setup guide](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [OAuth client registration](https://developers.openai.com/plugins/build/auth)

For manual registration, set `STATIC_CLIENTS` to a JSON array and enter the
same ID and secret in the client. Copy the exact redirect URI shown by ChatGPT.
This example uses a placeholder secret for Claude.

```json
[
  {
    "client_id": "claude-private",
    "client_secret": "REPLACE_WITH_RANDOM_SECRET",
    "redirect_uris": ["https://claude.ai/api/mcp/auth_callback"]
  }
]
```

The default `ALLOWED_REDIRECT_HOSTS=claude.ai,chatgpt.com,grok.com` applies to redirect
URIs for all registration methods and to CIMD metadata hosts. Add `localhost`
only for local testing. CIMD retrieval requires HTTPS, rejects redirects and
non-public connection addresses, and permits document paths on the configured
hosts; add only hosts trusted to serve client metadata. Hosts must match exactly;
subdomains are not included. Sign-in uses
PKCE S256. Access tokens last one hour. Refresh tokens rotate and last 30 days.
Reusing a rotated refresh token revokes its token family. Reconnect if the OIDC
provider revokes authorization.

## Connect Grok

In Grok, add a custom connector using `<BASE>/mcp`, then sign in through your
OIDC provider. Dynamic registration uses Grok's
`https://grok.com/connectors-oauth-exchange-code/` redirect. The connector is
registered as a public OAuth client and must use PKCE S256.
If `ALLOWED_REDIRECT_HOSTS` is already set in `.env`, add `grok.com` to that
list and restart the server; changing the default does not update existing settings.

## Use it in chat

- “Show my athlete profile and my VirtualRide activities from the last seven days.”
- “Build a 60-minute Zone 2 workout with a warm-up and cooldown. Show me IF and
  TSS, then schedule it for tomorrow after I confirm.”
- “Read today's gym session and append one set of squats at 60 kg for eight reps.”
  Check with `gym_get` before retrying an append.
- “Import my latest Zwift ride into today's training record and show the changes.”
- “Compare my dashboard FTP target with my working FTP.”
- “Summarize my coaching context for this morning and flag what is missing.”

| Area             | Tools                                                                                                                                              |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workouts         | `workout_build`, `workout_schedule`, `workout_list`, `workout_delete`                                                                              |
| Rides            | `activity_list`, `activity_get`, `activity_streams`, `activity_compare`, `training_load`                                                           |
| Athlete profile  | `athlete_profile`, `athlete_set_ftp`                                                                                                               |
| Masterplan       | `get_masterplan`, `save_masterplan`, `get_masterplan_history`                                                                                      |
| Daily planning   | `start_planning_interview`, `propose_daily_plan`, `save_daily_plan`, `get_daily_plan`, `list_daily_plans`, `move_daily_plan`, `compare_daily_plan` |
| Training records | `log_list`, `log_get`, `log_write`, `gym_get`, `gym_append_sets`                                                                                   |
| MetricCore       | `weight_series`, `nutrition_summary`, `body_measurements`, `coach_dashboard`                                                                       |
| Coaching context | `get_coaching_context`                                                                                                                             |

Use `get_coaching_context` for a morning check-in, daily planning, or weekly
review. It accepts an optional `date` and IANA `timezone`, plus `history_days`
(default 28, maximum 90) and `planning_days` (default 7, maximum 14). It
reports unavailable sources and does not write training or plan data. For
historical reference dates it excludes MetricCore actuals and measurements
whose recording times cannot be reconstructed; see
[definitions and limitations](ASSUMPTIONS.md#coaching-context).

`workout_build` accepts `name`, `steps`, and an optional `description`. A 10-minute
step at 70% of FTP and 90 rpm looks like
`{"type":"steady","sec":600,"power":0.7,"cadence":90}`.
Pass the returned `workout_id` to `workout_schedule` or provide an inline
`workout`. To export manually, use `target=local` and save the returned XML
resource as a `.zwo` file in `Documents/Zwift/Workouts/<ID>`. Set `rescale=false`
to skip the profile lookup. With the updated MetricCore backend, scheduling the
same workout for the same date upserts the Intervals event and may overwrite
manual edits. Check the calendar for pre-existing duplicates or an uncertain
upload result before retrying; atomicity for concurrent provider requests has
not been established. For a separately approved rollout, update MetricCore
first: an older backend rejects the new upsert request before provider upload,
and an older MCP still uses create-only behavior with the updated backend.

Use `athlete_set_ftp` with `kind=work` to update the per-user working FTP stored
in MetricCore.
After an FTP test, `kind=reference` updates the reference in Intervals.icu.
Set the same reference value in Zwift. Automatic future-workout rescheduling is
temporarily disabled: `reschedule_future=true` fails before changing FTP.
If an Intervals reference FTP update or its MetricCore record cannot be
confirmed, check both services before retrying.

Before `log_write` or `gym_append_sets`, read the day with `log_get` and pass
its `revision` (`"0"` means no day exists). `log_write` merges nested fields
without silently replacing existing arrays; use `gym_append_sets` to add sets.
For legacy strength sessions, `changes.gym.RPE` records the overall session
effort from 0 to 10, independently of set RIR and ride RPE.
For v2 strength sessions, the corresponding value is `session.measured.RPE`;
use the revision-checked `save_actuals_v2` workflow.
Set `ride_from_activity_id` to import ride data into the selected date. Stale
revisions, duplicate entries and incompatible legacy data fail without a write.
On an uncertain result, read and review the day before retrying an append.
Update MetricCore first in any separately approved rollout; older MCP clients
cannot write actuals to the new backend, and this MCP rejects an older backend.

### Log a meal

Use the optional `log_meal` prompt, or ask for example: “I had a bowl of
yogurt and fruit for breakfast. Can I share a photo to estimate and log it?”
In an AI app that supports images, share a meal photo; for packaged food,
include the nutrition table and the amount eaten. Otherwise describe the food
and quantities. Review the estimated foods, amounts, macros, calories, and
previous and proposed daily totals before explicitly approving a save.
Estimates can be wrong, especially for oils, sauces, or hidden ingredients.

The AI app provider processes the photo; this MCP server does not process or
receive the image. Existing meal descriptions and other records are retained.
If a previous meal has no known totals, or a correction has no known old
contribution, supply that information rather than assuming zero. After a
conflict or uncertain save, reread the day before deciding what to do next.

Clients that support MCP resources can read `zwift://athlete/zones`,
`zwift://workouts/{id}.zwo`, and `zwift://plan/week`. The available prompts are
`planning_interview`, `log_meal`, `z2_session`, `post_ride`, and `weekly_review`.

## Daily plans and plan-versus-actual comparison

### Structured planning interview

Call `start_planning_interview` before initial planning or a plan change. Omit
`mode` unless the user chose one; a neutral template or an empty macrocycle
selects `initial`, while an existing macrocycle selects `change`. If the
masterplan is unavailable, the mode remains undecided. The result contains
known information with sources, prioritized missing topics, unavailable sources,
and a guide. Template values are never presented as personal facts. The
`planning_interview` prompt is optional: the tool works without prompt support.

The tool only issues GET requests. MetricCore currently initializes a missing
masterplan version snapshot when its masterplan is first read, so this GET can
have that backend-side persistence effect even though the interview makes no
write request. Intervals data covers cycling activities; MetricCore actuals
provide separately recorded gym session counts. These are not a combined
training-hour total.

Examples (the agent should ask only what remains unknown):

**Initial planning**

> User: Ich möchte mit einem Rad- und Gym-Plan anfangen.
>
> Agent: Ich sehe noch keinen persönlichen Plan. Deine vorhandenen Daten
> zeigen [bekannte Trainingsdaten mit Zeitraum]. Stimmt das? Was ist dein
> wichtigstes Ziel und wie sollen Rad und Gym gewichtet werden?
>
> User: Ein Radrennen ist mir wichtiger, Gym zweimal pro Woche.
>
> Agent: Gibt es feste Termine oder Wettkämpfe?

After the remaining answers, the agent summarizes goals, constraints and
assumptions for confirmation, shows the proposed masterplan changes without
raw JSON, and saves only after explicit approval. It then discusses the first
week and proposes individual days with `propose_daily_plan`.

**Two weeks with less time**

> User: Ich habe zwei Wochen weniger Zeit.
>
> Agent: Bekannt sind [relevante Phase und Wochenumfang]. Stimmt das?
> Für welche zwei Wochen gilt die Änderung?
>
> User: Vom 1. bis 14. Juni.
>
> Agent: Was soll in dieser Zeit unbedingt bleiben?

The agent checks saved daily plans in that period, identifies conflicts, and
discusses the smallest suitable changes. A temporary change need not revise the
masterplan; it is not applied without approval.

**New season goal**

> User: Ich habe ein neues Saisonziel: ein Rennen im September.
>
> Agent: Dein aktueller Plan enthält [bekannte Ziele und Phase]. Stimmt das?
> An welchem Tag ist das Rennen?
>
> User: Am 12. September.
>
> Agent: Was aus dem bisherigen Plan soll unbedingt bleiben?

After confirming the summary, the agent explains the old and new plan and
why a new masterplan version is appropriate. `save_masterplan` requires the
read plan ID and version and the user's explicit consent; on conflict, reread
and compare rather than overwrite.

An external agent creates a `DAY_PLAN v1` and stores it by account and date in
MetricCore through `PUT /api/daily-plans/{date}`.
The two GET routes return a single plan or a date range. The MCP server compares
plans against the separately stored `actuals` records.
[OpenAPI specification](https://github.com/thomeudt/metriccore/blob/main/workout-tracker-backend/openapi.yaml)

### Coaching workflow

1. Use `get_daily_plan` before creating or modifying a plan. A successful
   response with `plan: null` and `revision: 0` means the date has no saved plan.
   Resolve any read error before replacing a plan.
2. Call `propose_daily_plan` with the complete plan, the revision from the read,
   and a short reason. The proposal does not write. The user can adjust the card
   and save it; the agent must not save it a second time. Without a supported
   app host, show the text proposal and ask for explicit consent before calling
   `save_daily_plan`. Use `planned` for a new
   plan and explicitly provide `revision: 0`. For an edit, carry forward unchanged
   fields, set `status` to `updated`, and provide the revision returned by the read.
   Revisions are separate from the plan, never part of `DAY_PLAN v1`.
3. Use `list_daily_plans` when planning or reviewing a week. At the end of the
   day, use `compare_daily_plan` to review differences and inform the next plan.
   Treat missing actuals as unknown.
4. On a conflict, read the current plan again, show the differences to the user,
   and reapply the agreed change with the new revision. Never retry or overwrite
   automatically.

When considering an extension, compare the advertised descriptions and input
schemas from `tools/list` with the full OpenAPI specification. Check what is
registered, what the coaching workflow uses, and what the deployed installation
can reach.

### API and deployment

The bundled MCP App needs no additional environment variables. Build the image
normally; the HTML resource is included and makes no direct network requests.
The connector must allow app tool calls for the card to read and save plans.
The card checks the current revision when opened. A conflict requires a new
proposal; an uncertain save is checked but is never automatically retried.
Comparison looks back 180 days and prefers the latest matching gym session type,
then the session with the most matching exercise names.

Manual connector checks after deployment:

- Claude web and iOS: reconnect or refresh tools, request a proposal for a
  test date, edit a field, verify nothing changes before saving, then save and
  reread the plan. Check dark mode, keyboard access, and an outdated proposal.
- ChatGPT web: perform the same read/propose/edit/save/reread flow. If the host
  does not render the app, verify the text fallback and explicit consent flow.
- For both, check that a conflict never overwrites newer data and that
  “Im Chat ändern” transfers the draft without saving.

Host support and confirmations can vary by client version. Test with a
non-production account and synthetic data before use with real plans.

On first setup, back up the MetricCore database, install the backend dependencies
with `npm ci`, and start the backend. It creates `daily_plans` automatically.
Start the MCP container and load its tools in your connector.

- `save_daily_plan` expects a complete `DAY_PLAN v1` object under `plan`.
- Historical unknown fields must be retained unchanged. Use ordered,
  revision-checked `targetOperations` to edit, move, insert or remove gym
  targets; removing a target also removes its unknown fields. The approval card
  displays proposed operations and forwards them with any card edits. Plans
  containing keys the parser cannot preserve are rejected rather than reduced.
  It requires `revision` from the last read (or explicitly `0` for an absent
  plan), and replaces the plan only if that revision still matches. Each
  `gym.targets` entry describes one set type; split
  top and backoff sets into separate entries. [Example payload](../test/fixtures/day-plan.json)
- `get_daily_plan` and `compare_daily_plan` default to today. An absent plan
  gives `plan: null`. If either side is missing, the comparison returns the
  available side and `comparison: null`.
- `list_daily_plans` accepts ISO dates in `from` and `to` and returns up to
  366 days, including both endpoints, with revisions in a separate date-keyed
  `revisions` object.
- `move_daily_plan` requires `date`, `destination`, the source `revision`, the
  destination `targetRevision` (0 if absent), and `swap`. Read both dates first.
  Set `swap: true` only at the user's explicit request. A move or swap does not
  move any workout in Intervals.icu or Zwift.
- `compare_daily_plan` subtracts targets from actuals for set counts, ride data,
  and macros. It shows planned and recorded supplement intake side by side.
  Positive heart rate drift differences indicate how far the drift exceeded
  the limit in percentage points. Missing measurements remain `null`.

> Read my plan for tomorrow. Apply the changes we discussed and save the complete
> plan after I confirm. Also compare today's training with today's targets.

Use `workout_schedule`, `log_write`, and `athlete_set_ftp` for calendar uploads,
actuals, and FTP changes. Saving a daily plan only updates that plan.

In MetricCore, saved daily plans appear in the Heute and Plan views. Use
**Plan bearbeiten** to edit a day without completed training.

### Morning check-in

Before planning the day, use `log_write` to save the reported actuals for that
date. Use `sleep_h`, `stress`, and the optional fields below. Include
`morning_weight_kg` only when measured. Then save the agreed daily plan with
`save_daily_plan`. When supplementing a record, send only the fields to change.

| Field                              | Example          |
| ---------------------------------- | ---------------- |
| `changes.morning_check.energy`     | `feeling rested` |
| `changes.morning_check.soreness`   | `no soreness`    |
| `changes.morning_check.discomfort` | `no discomfort`  |

Each field accepts 1–500 characters of free text after trimming. Keep explicit
negative reports as text and omit unreported values. Use `gym.feels` for
training-specific joint feedback.

Run `curl -si https://zwift-mcp.example.de/mcp` against your deployment to check the server without signing in.
The `X-MetricCore-Morning-Check` header lists the three keys. Refresh the
connected client's tool list and inspect the `log_write` schema.

### Health observations in coaching context

`get_coaching_context` may include aggregate health observations only when
`health:read` is configured and the authenticated user has enabled sharing in
MetricCore. MetricCore remains responsible for source consent, synchronization,
aggregation, and account isolation. The MCP makes no separate health request
and does not cache health observations. A historical reference date omits the
health section because the backend does not provide historical health snapshots.

The optional section contains only allowlisted daily summaries: SDNN HRV,
resting heart rate, respiratory rate, body mass, and separately labeled
calendar-day or overnight sleep windows. It includes source and coverage
metadata needed to interpret derived values, but not raw observations or
external observation IDs. Do not add the two sleep windows together. Missing
values mean unknown, not zero; partial and stale observations are identified,
and wearable measurements complement rather than replace subjective readiness.
These summaries are not medical diagnoses.

## Masterplan

On first access, MetricCore imports the selected plan from `plans/` into SQLite
as version 1. Revisions are scoped to the OIDC account and plan variant.
The training dashboard uses the latest saved revision of the selected variant.
Deploy a MetricCore version exposing `/api/training/...` before deploying this
MCP version. The existing MCP tool name `coach_dashboard` remains unchanged.
Optional competitions use `goals.performance.competitions`: entries have a
non-empty `name`, ISO `date`, and optional `sport` (`bike` or `gym`); they are
available through the masterplan and the dashboard's `performance_goals`.

- `get_masterplan` reads the plan. Use `section` for part of it, such as
  `strategy`, `goals`, or `training.macrocycle`. Use `version` to read a past revision.
- `save_masterplan` accepts `plan_id`, `expected_version`, and `markdown`.
  The server assigns the next version number. If you supply `version`, it
  must match that number. On conflict, load the current plan and reapply the changes.
- `get_masterplan_history` lists revisions of the selected variant newest first.
  Use `limit` and `offset` to page through the results.

To update measurable goals or training phases, load the relevant JSON section,
edit it, and send it back with its marker. Each submitted section replaces its
entire field. Omitted sections stay as they are. Free-form Markdown updates
the strategy. This example replaces the training phase section.

````markdown
```json metriccore:training.macrocycle
[
  {
    "phase_id": "winter",
    "name": "Winter base",
    "start_date": "2027-01-01",
    "end_date": "2027-02-28",
    "ftp_target_W": 260
  }
]
```
````

The dashboard uses the active phase's FTP target first, then the general target
in `goals.performance.bike.ftp_target_W`. Set a general weight target in
`goals.long_term_weight_goal_kg`. The dashboard reports an active phase only
when the selected date falls within its range.

## Security

Use the private reporting process described in the [security policy](../SECURITY.md).

## License

[MIT](../LICENSE)
