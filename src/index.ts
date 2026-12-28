import { readFileSync } from 'node:fs';
import { configuration } from './config.js';
import { createApp } from './server.js';

const { version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as {
  version: string;
};
const buildCommit = process.env.BUILD_COMMIT;
if (buildCommit && buildCommit !== 'unknown' && !/^[0-9a-f]{4,40}$/i.test(buildCommit)) {
  console.error("Invalid BUILD_COMMIT: expected a Git commit hash or 'unknown'.");
  process.exit(1);
}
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
  logger.info(
    {
      port: result.data.PORT,
      version,
      commit: buildCommit || 'unknown',
    },
    'Listening',
  ),
);
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => http.close(() => store.db.close()));
