# Zwift MCP

[![CI](https://github.com/thomeudt/zwift-mcp/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/thomeudt/zwift-mcp/actions/workflows/ci.yml?query=branch%3Amain)

Zwift MCP connects an MCP client such as Claude or ChatGPT to your cycling and
strength-training workflows. It can build Zwift workouts, schedule them through
Intervals.icu, and work with plans and training records in
[MetricCore](https://github.com/thomeudt/metriccore).

## What you can do

- Build a workout, review it, and schedule it in Intervals.icu.
- Discuss and save daily plans, then compare them with recorded training.
- Read activities and training load, or log gym sets and other actuals.
- Review a masterplan and make approved changes.
- Get a read-only coaching overview of strategy, readiness, recent training,
  plans, and missing data with `get_coaching_context`.

For example: “Build a 60-minute Zone 2 workout, show me the estimate, and
schedule it for tomorrow after I confirm.”

Saving a daily plan, recording actuals, and scheduling a workout are separate
operations; one succeeding does not imply the others succeeded. Check the
calendar before retrying an uncertain upload, and check the training record
before retrying an uncertain set append.

The coaching overview combines MetricCore with available Intervals.icu data.
It reports partial failures and does not prescribe or modify training. For
historical reference dates, MetricCore actuals and measurements are excluded
because their recording times cannot be reliably reconstructed. See
[assumptions and limitations](docs/ASSUMPTIONS.md#coaching-context).

## How it fits together

Your MCP client connects to this server over HTTPS. The server uses
user-delegated authorization to access MetricCore, which stores the user's
training data and proxies Intervals.icu requests using that user's configured
integration. MCP does not use a shared Intervals credential.

```text
Claude / ChatGPT  →  Zwift MCP  →  MetricCore  →  Intervals.icu
```

## Get started

Use Node.js 24 and npm. Running the complete integration requires MetricCore,
an OIDC provider configured for delegated access, and an Intervals.icu account
connected in MetricCore.

1. Copy `.env.example` to `.env`, restrict its permissions, and configure the
   public URL, encryption key, OIDC provider, and MetricCore resource as
   described in the [setup guide](docs/guide.md#setup).
2. Install dependencies, check, build, and start:

   ```sh
   npm ci
   npm run check
   npm run build
   npm start
   ```

3. Expose the service through HTTPS and connect your client to
   `https://<your-domain>/mcp`. See
   [deployment](docs/guide.md#docker-and-https) and
   [client connection](docs/guide.md#connect-claude-and-chatgpt).

For development, build once before `npm run dev` to generate the MCP App
resource; rebuild it after app changes. See [Contributing](CONTRIBUTING.md).

## Docker and HTTPS

See the [deployment guide](docs/guide.md#docker-and-https) for Docker, reverse
proxy, rate limits, and backup guidance, or
[Docker Compose on a VM](docs/guide.md#proxmox-with-docker-compose).

## Documentation

- [Setup, deployment, available tools, and coaching workflows](docs/guide.md)
- [Assumptions and limitations](docs/ASSUMPTIONS.md)
- [MetricCore delegated-access contract](docs/metriccore-delegation-contract.md)
- [MetricCore API specification](docs/metriccore-openapi.yaml)
- [Shared reliability roadmap](https://github.com/thomeudt/metriccore/blob/main/docs/ROADMAP.md)
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## License

[MIT](LICENSE).
