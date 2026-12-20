import { configuration } from './config.js';
import { createApp } from './server.js';

const result = configuration.safeParse(process.env);
if (!result.success) {
  console.error(
    'Invalid configuration fields:',
    result.error.issues.map((i) => i.path.join('.')).join(', '),
  );
  process.exit(1);
}
const { app, logger, store } = createApp(result.data);
const http = app.listen(result.data.PORT, () =>
  logger.info({ port: result.data.PORT }, 'Listening'),
);
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => http.close(() => store.db.close()));
