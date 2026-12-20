import express, { type ErrorRequestHandler } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { pino } from 'pino';
import type { Config } from './config.js';
import { Google } from './auth/google.js';
import { oauth } from './auth/oauth.js';
import { Store } from './store/db.js';
import { context } from './mcp/context.js';
import { register } from './mcp/register.js';

export function createApp(c: Config, store = new Store(c), google = new Google(c, store)) {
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
  // Only log fixed protocol stages, never request URLs, headers, payloads or tool names.
  app.post('/token', (_req, res, next) => {
    res.once('finish', () =>
      logger.info({ stage: 'token', status: res.statusCode }, 'Connector handshake'),
    );
    next();
  });
  app.use(express.urlencoded({ extended: false, limit: '32kb' }));
  app.use(['/token', '/register'], express.json({ limit: '32kb' }));
  const bearer = oauth(app, c, store, google, logger);
  app.use(
    '/mcp',
    (req, res, next) => {
      const hasAuthorization = Boolean(req.get('Authorization'));
      res.once('finish', () => {
        const status = res.statusCode;
        const method: unknown = req.body?.method;
        const stage =
          method === 'initialize' ||
          method === 'notifications/initialized' ||
          method === 'tools/list'
            ? method
            : 'mcp';
        if (stage !== 'mcp' || status >= 400)
          logger.info({ stage, status, hasAuthorization }, 'Connector handshake');
      });
      const origin = req.get('Origin');
      if (
        origin !== undefined &&
        origin !== c.PUBLIC_BASE_URL &&
        !['https://claude.ai', 'https://chatgpt.com'].includes(origin)
      )
        return res.sendStatus(403);
      next();
    },
    bearer,
  );
  app.post('/mcp', express.json({ limit: '1mb' }), async (req, res) => {
    const server = register(context(c, store, google, req.user!.sub));
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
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
