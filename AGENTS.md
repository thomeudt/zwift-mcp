# Agent instructions

- Follow CONTRIBUTING.md, existing TypeScript conventions and delegation docs.
- MetricCore owns health aggregation and personal references; MCP validates and
  forwards compact aggregates only. Do not implement duplicate calculations.
- Preserve health:read, independent coaching consent, authenticated user scope
  and current-reference gating. General scopes grant no health access.
- Use fixed output field/unit allowlists. No raw samples, IDs, credentials or
  real health values in logs, tests, analytics or crash reports.
- Missing and partial capture remain unknown. SDNN is not RMSSD; wrist
  temperature is not core. Preserve subjective check-ins and separate loads;
  no readiness score, diagnosis or automatic training clearance.
- Update schemas, descriptions, delegation docs and focused synthetic tests.
  Use Node.js 24; run lint/format/typecheck/tests and build for changed code.
- Do not alter production identity configuration, invoke live services or
  deploy/restart production without separate explicit approval.
