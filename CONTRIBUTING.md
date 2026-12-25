# Contributing

Thank you for helping improve Zwift MCP. Please keep changes small, reviewable,
and covered by tests or a reproducible verification step.

## Development setup

Use Node.js 24, as specified in `.nvmrc`, and npm:

```sh
nvm use
npm ci
```

Copy `.env.example` to `.env` and replace placeholder values before running the
server locally:

```sh
cp .env.example .env
npm run dev
```

Keep `.env`, credentials, access and refresh tokens, cookies, API keys, SQLite
backups, and personal training data out of commits and issue reports.

## Before submitting

Run the complete local check and build:

```sh
npm run check
npm run build
```

`npm run check` runs ESLint, Prettier validation, the TypeScript type checker,
and Vitest. CI performs the same check and also runs the build.

For a focused test run, use `npm test`. Use the existing fix and formatting
commands for routine cleanup:

```sh
npm run lint:fix
npm run format
npm run typecheck
```

If a change affects setup or deployment behavior, update the relevant section
of `README.md` and any affected documentation in `docs/`.

## Pull requests

- Describe the problem and the resulting behavior.
- Link related issues when applicable.
- Explain configuration or migration requirements.
- Include test coverage or exact manual verification steps.
- Do not commit secrets or unrelated generated files.

The pull request should pass CI on Node.js 24. Pull requests that change user
visible behavior should include concise documentation updates.

## Bug reports and feature requests

Use the GitHub issue templates for bug reports and feature requests. Search
existing issues first and avoid duplicate reports.

For suspected vulnerabilities, do not publish technical details in a public
issue. Follow the private reporting process in `SECURITY.md`.
