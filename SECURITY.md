# Security Policy

## Supported versions

Security fixes are applied to the latest code on `main`. If you run a
self-hosted instance, deploy an updated build after a fix is published. Include
the commit or image tag you are running when reporting a problem.

## Report a vulnerability

Open the repository's [Security tab](https://github.com/thomeudt/zwift-mcp/security)
and select **Report a vulnerability** if the option is available. If it is
unavailable, open a brief issue asking for a private reporting channel. Keep the
technical details out of the public issue.

A useful private report includes the affected commit, the component or endpoint,
the impact you observed, and reproduction steps using synthetic data on an
instance you control. Redact access and refresh tokens, client secrets, API keys,
cookies, account identifiers, and personal training data. Share a small
sanitized excerpt if logs are relevant, and keep the details private while a
fix is being prepared.

## Self-hosted deployments

- Run the MCP server behind a TLS reverse proxy and keep its HTTP port private.
  Configure the trusted proxy hop and have the proxy overwrite incoming
  forwarding headers.
- Keep `ALLOWED_REDIRECT_HOSTS` limited to trusted OAuth redirect and CIMD
  metadata hosts. Grant the OIDC client only the MetricCore scopes needed for
  your workflow.
- Restrict access to `.env` and SQLite backups. Keep `TOKEN_ENC_KEY` separate
  from database backups. Exclude authorization headers, cookies, and request
  bodies from proxy logs.

See the [deployment instructions](README.md#docker-and-https) for configuration
details.
