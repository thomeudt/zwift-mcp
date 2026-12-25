import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { Agent } from 'undici';
import { z } from 'zod';
import { redirects, type Config } from '../config.js';
import type { Store } from '../store/db.js';

export function allowed(uri: string, c: Config) {
  const u = new URL(uri);
  return (
    !u.username &&
    !u.password &&
    !uri.includes('#') &&
    c.ALLOWED_REDIRECT_HOSTS.includes(u.hostname) &&
    (u.protocol === 'https:' || (u.hostname === 'localhost' && u.protocol === 'http:'))
  );
}
export function publicIP(address: string) {
  const ip = ipaddr.parse(address);
  return ip.range() === 'unicast' && (ip.kind() === 'ipv4' || ip.match(ipaddr.parse('2000::'), 3));
}
export function metadata(id: string, data: unknown) {
  return z
    .object({
      client_id: z.literal(id),
      redirect_uris: redirects,
      token_endpoint_auth_method: z.string().optional(),
      token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
    })
    .refine(
      (x) =>
        x.token_endpoint_auth_methods_supported?.includes('none') ??
        (!x.token_endpoint_auth_method || x.token_endpoint_auth_method === 'none'),
    )
    .parse(data).redirect_uris;
}
export async function cimd(id: string, store: Store, c: Config) {
  const url = z.url({ protocol: /^https$/ }).parse(id);
  const u = new URL(url);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const allowedHost = c.ALLOWED_REDIRECT_HOSTS.find((hostname) => hostname === u.hostname);
  if (
    !allowedHost ||
    u.username ||
    u.password ||
    id.includes('#') ||
    u.port ||
    u.pathname === '/' ||
    (isIP(host) && !publicIP(host))
  )
    throw Error();
  const metadataUrl = new URL('https://' + allowedHost);
  metadataUrl.pathname = u.pathname;
  metadataUrl.search = u.search;
  const cached = store.get<string[]>('cimd', id);
  if (cached) return cached;
  // Check the addresses used by the socket itself to prevent DNS rebinding.
  const dispatcher = new Agent({
    connect: {
      lookup(hostname, options, callback) {
        lookup(hostname, { all: true })
          .then((records) => {
            const first = records[0];
            if (!first || !records.every((a) => publicIP(a.address))) throw Error();
            if (options.all) callback(null, records);
            else callback(null, first.address, first.family);
          })
          .catch(() => callback(Error('Address blocked'), '', 0));
      },
    },
  });
  const signal = AbortSignal.timeout(5000);
  try {
    const options = {
      dispatcher,
      signal,
      redirect: 'error' as const,
      headers: { accept: 'application/json' },
    };
    const response = await fetch(metadataUrl, options);
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > 10240)
      throw Error();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const part of response.body) {
      size += part.byteLength;
      if (size > 10240) throw Error();
      chunks.push(Buffer.from(part));
    }
    const result = metadata(id, JSON.parse(Buffer.concat(chunks).toString()));
    store.put('cimd', id, result, 300);
    return result;
  } finally {
    void dispatcher.destroy();
  }
}
