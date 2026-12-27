import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import ipaddr from 'ipaddr.js';

type Resolve = (host: string, done: (error: Error | null, addresses: LookupAddress[]) => void) => void;
const resolveAll: Resolve = (host, done) => dnsLookup(host, { all: true }, done);

const isPublic = (address: string) => ipaddr.process(address).range() === 'unicast';

/** Why a merchant's URL can't be used, or null. The address behind it is checked when we connect. */
export function urlProblem(url: string): string | null {
  const { protocol, username, password, port, hostname } = new URL(url);
  if (protocol !== 'https:') return 'must be https';
  if (username || password) return 'must not contain credentials';
  if (port && port !== '8443') return 'must use port 443 or 8443';
  if (isIP(hostname.replace(/^\[|\]$/g, ''))) return 'must be a host name';
  return null;
}

/**
 * Resolves, checks and hands the socket the same addresses it checked. Checking the name first and
 * letting the HTTP client look it up again would leave a gap for DNS rebinding.
 */
export function publicOnlyLookup(resolve: Resolve = resolveAll): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, (error, addresses) => {
      const blocked = addresses?.find(({ address }) => !isPublic(address));
      const failure = error ?? (blocked && new Error(`${hostname} resolves to a private address`));
      if (failure) callback(failure, '');
      else if (options.all) callback(null, addresses);
      else callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

/** POSTs and returns the status. Redirects are not followed and the response body is ignored. */
export function post(
  url: string,
  headers: Record<string, string>,
  body: string,
  lookup: LookupFunction | undefined,
  timeoutMs = 10_000,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = (url.startsWith('https:') ? https : http).request(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      agent: false,
      lookup,
      signal: AbortSignal.timeout(timeoutMs),
    });
    request.on('error', reject);
    request.on('response', (response) => {
      resolve(response.statusCode ?? 0);
      response.destroy();
    });
    request.end(body);
  });
}
