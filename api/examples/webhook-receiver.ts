// What a merchant runs. WEBHOOK_SECRET=whsec_... node api/examples/webhook-receiver.ts
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

const TOLERANCE_SECONDS = 5 * 60;

/** `body` has to be the raw bytes. Parsing and re-encoding the JSON changes them. */
export function verify(
  headers: IncomingHttpHeaders,
  body: string,
  secret: string,
  now = Date.now(),
): boolean {
  const id = String(headers['webhook-id']);
  const timestamp = Number(headers['webhook-timestamp']);
  if (!(Math.abs(now / 1000 - timestamp) <= TOLERANCE_SECONDS)) return false;
  const key = Buffer.from(secret.replace('whsec_', ''), 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest();
  return String(headers['webhook-signature'])
    .split(' ')
    .filter((part) => part.startsWith('v1,'))
    .map((part) => Buffer.from(part.slice(3), 'base64'))
    .some((given) => given.length === expected.length && timingSafeEqual(given, expected));
}

/** `secret` is a function because the demo learns it only after the endpoint is registered. */
export function startReceiver(secret: () => string, onEvent: (event: { id: string; type: string }) => void) {
  const seen = new Set<string>(); // a table with a unique key in real life
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (!verify(request.headers, body, secret())) return response.writeHead(401).end();
      const event = JSON.parse(body) as { id: string; type: string };
      if (!seen.has(event.id)) onEvent(event);
      seen.add(event.id);
      response.writeHead(204).end();
    });
  });
  return new Promise<{ url: string; stop: () => void }>((resolve) => {
    server.listen(Number(process.env.RECEIVER_PORT ?? 0), '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}/webhooks`, stop: () => server.close() });
    });
  });
}

if (import.meta.main) {
  const secret = process.env.WEBHOOK_SECRET;
  if (!secret) throw new Error('Set WEBHOOK_SECRET');
  const { url } = await startReceiver(
    () => secret,
    (event) => console.log(event.type, event),
  );
  console.log(`Listening on ${url}`);
}
