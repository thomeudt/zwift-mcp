# Zwift MCP

Connect Claude or ChatGPT to MetricCore and Intervals.icu.

Zwift MCP lets you discuss your training, review plans, and prepare cycling
workouts with your AI. It is a companion to
[MetricCore](https://github.com/thomeudt/metriccore), which stores your training
data and connects your Intervals.icu account; MetricCore is required.

## Try asking

With separate Health read authorization and MetricCore coaching-sharing consent,
the coaching context now supports nightly recovery, sleep stages, personal
median/MAD references, source-aware activity and compact 28-day trends. Missing
values remain unknown. All calculations belong to MetricCore; MCP forwards only
validated aggregates. See [the health contract](docs/metriccore-delegation-contract.md#coaching-health-observations).

- "What does my recent training look like, and what information is missing?"
- "Help me plan tomorrow's strength and cycling sessions."
- "Build a 60-minute Zone 2 workout and show it to me before scheduling."

Plan changes, recorded training, and workout scheduling are separate actions.
Review changes before approving them; check the relevant service before
retrying an uncertain operation.

## Get started

You'll need MetricCore and a connected Intervals.icu account. The
[setup and connection guide](docs/guide.md) covers the required sign-in
provider, deployment, and connecting your AI client.

## Learn more

- [Setup, deployment, and available tools](docs/guide.md)
- [Assumptions and limitations](docs/ASSUMPTIONS.md)
- [MetricCore delegated-access contract](docs/metriccore-delegation-contract.md)
- [MetricCore API specification](https://github.com/thomeudt/metriccore/blob/main/workout-tracker-backend/openapi.yaml)
- [Shared roadmap](https://github.com/thomeudt/metriccore/blob/main/docs/ROADMAP.md)
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## License

[MIT](LICENSE).
