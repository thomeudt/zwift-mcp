import express, { type ErrorRequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { pino } from 'pino';
import type { Config } from './config.js';
import { morningCheck } from './adapters/metriccore.js';
import { OIDC } from './auth/oidc.js';
import { oauth } from './auth/oauth.js';
import { Store } from './store/db.js';
import { context } from './mcp/context.js';
import { register } from './mcp/register.js';

const allowedOrigins = new Set(['https://claude.ai', 'https://chatgpt.com', 'https://grok.com']);

// HTTP 200 can carry a JSON-RPC error. Retain only the outcome for this request.
class HandshakeTransport extends StreamableHTTPServerTransport {
  outcome: { rpcError: number } | { toolCount: number } | undefined;
  override async send(...args: Parameters<StreamableHTTPServerTransport['send']>) {
    const [message] = args;
    if ('error' in message) this.outcome = { rpcError: message.error.code };
    else if ('result' in message && Array.isArray(message.result.tools))
      this.outcome = { toolCount: message.result.tools.length };
    await super.send(...args);
  }
}

export function createApp(c: Config, store = new Store(c), oidc = new OIDC(c, store)) {
  const app = express();
  const logger = pino({
    level: c.LOG_LEVEL,
    redact: {
      remove: true,
      paths: [
        'authorization',
        'cookie',
        'body',
        'req',
        'res',
        'headers',
        'user',
        'health',
        'access_token',
        'refresh_token',
        'id_token',
        'token',
        'client_secret',
      ].flatMap((k) => [k, '*.' + k]),
    },
  });
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((_req, res, next) => {
    res.set({
      'Strict-Transport-Security': 'max-age=31536000',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    });
    next();
  });
  app.get('/healthz', (_req, res) => res.status(200).end());
  // Only log fixed protocol stages, never request URLs, headers, payloads or tool names.
  app.post('/token', (_req, res, next) => {
    res.once('finish', () =>
      logger.info({ stage: 'token', status: res.statusCode }, 'Connector handshake'),
    );
    next();
  });
  app.use(
    '/mcp',
    rateLimit({ windowMs: 60000, limit: 120, standardHeaders: true, legacyHeaders: false }),
  );
  app.use(express.urlencoded({ extended: false, limit: '32kb' }));
  app.use(['/token', '/register'], express.json({ limit: '32kb' }));
  const bearer = oauth(app, c, store, oidc, logger);
  app.use(
    '/mcp',
    (req, res, next) => {
      res.set('X-MetricCore-Morning-Check', Object.keys(morningCheck.shape).join(','));
      const hasAuthorization = Boolean(req.get('Authorization'));
      res.once('finish', () => {
        const status = res.statusCode;
        const method: unknown = req.body?.method;
        const stage =
          method === 'server/discover' ||
          method === 'initialize' ||
          method === 'notifications/initialized' ||
          method === 'tools/list'
            ? method
            : 'mcp';
        if (stage !== 'mcp' || status >= 400) {
          const version = req.get('MCP-Protocol-Version');
          const unsupportedVersion =
            version !== undefined && !SUPPORTED_PROTOCOL_VERSIONS.includes(version);
          logger.info(
            {
              stage,
              status,
              hasAuthorization,
              ...(unsupportedVersion && { unsupportedVersion: true }),
              ...(stage !== 'mcp' && res.locals.handshake?.outcome),
            },
            'Connector handshake',
          );
        }
      });
      const origin = req.get('Origin');
      if (origin !== undefined && origin !== c.PUBLIC_BASE_URL && !allowedOrigins.has(origin))
        return res.sendStatus(403);
      next();
    },
    bearer,
  );
  app.post('/mcp', express.json({ limit: '1mb' }), async (req, res) => {
    const server = register(context(c, oidc, req.user!.sub));
    const transport = new HandshakeTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.locals.handshake = transport;
    res.once('close', () => {
      void server.close().catch(() => logger.warn('Transport shutdown failed'));
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all('/mcp', (_req, res) => res.set('Allow', 'POST').sendStatus(405));
  const error: ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) return next();
    const status = err?.status === 413 ? 413 : err?.status === 400 ? 400 : 500;
    logger.warn({ status }, 'Request failed');
    res.status(status).json({ error: status === 500 ? 'server_error' : 'invalid_request' });
  };
  app.use(error);
  return { app, logger, store };
}
