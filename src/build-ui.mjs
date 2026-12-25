import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const result = await build({
  entryPoints: ['src/ui/approval.ts'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  write: false,
});
const script = result.outputFiles[0].text.replaceAll('</script', '\\x3c/script');
const style = await readFile('src/ui/approval.css', 'utf8');
const hash = (value) => createHash('sha256').update(value).digest('base64');
const csp = `default-src 'none'; script-src 'sha256-${hash(script)}'; style-src 'sha256-${hash(style)}'; base-uri 'none'; form-action 'none'`;
const html = `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${csp}"><title>Plan-Freigabe</title><style>${style}</style></head><body><main id="app">Vorschlag wird geladen …</main><script>${script}</script></body></html>`;
await mkdir('dist/ui', { recursive: true });
await writeFile('dist/ui/approval.html', html);
