import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { accounts } from '@usdc-escrow/contracts/local';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { startReceiver, verify } from '../examples/webhook-receiver.ts';
import { loadConfig } from '../src/config.js';
import { post, publicOnlyLookup, urlProblem } from '../src/webhooks/safe-request.js';
import { signedHeaders } from '../src/webhooks/signature.js';
import { draftBody, startApp, type TestApp } from './harness.js';
import type { AgreementView, User } from './user.js';

interface Delivery {
  id: string;
  eventId: string;
  type: string;
  status: string;
  attempts: number;
  lastError: string | null;
}

describe('delivery', () => {
  let app: TestApp;
  let client: User;
  let merchant: Server;
  let url: string;
  let secret: string;
  let answer: number;
  let requests: { headers: IncomingHttpHeaders; body: string }[];

  beforeAll(async () => {
    app = await startApp();
    client = await app.signIn(accounts.client);
    await app.mint(accounts.client.address, 1_000_000_000_000n);
    merchant = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        requests.push({ headers: request.headers, body });
        response.writeHead(answer, { location: `${url}/elsewhere` }).end();
      });
    });
    await new Promise<void>((resolve) => merchant.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(merchant.address() as AddressInfo).port}/hook`;
  });
  afterAll(async () => {
    merchant.close();
    await app.stop();
  });

  let endpointId: string;
  beforeEach(async () => {
    requests = [];
    answer = 204;
    ({ id: endpointId, secret } = await client.call<{ id: string; secret: string }>(
      'POST',
      '/v1/webhooks/endpoints',
      { url },
    ));
  });
  afterEach(() => client.call('DELETE', `/v1/webhooks/endpoints/${endpointId}`));

  async function fund() {
    const { id } = await client.call<AgreementView>('POST', '/v1/agreements', draftBody(await app.now()));
    await client.fund(id);
    await app.confirm();
    return id;
  }
  const deliveries = () => client.call<Delivery[]>('GET', '/v1/webhooks/deliveries');

  test('a confirmed payment arrives once, signed so the merchant can check it', async () => {
    const id = await fund();
    await app.dispatcher.tick();
    await app.dispatcher.tick();
    expect(requests).toHaveLength(1);
    const { headers, body } = requests[0]!;
    const event = JSON.parse(body) as { id: string; type: string; data: object };
    expect(event).toMatchObject({ type: 'agreement.funded', data: { agreementId: id } });
    expect(headers['webhook-id']).toBe(event.id);
    expect(verify(headers, body, secret)).toBe(true);
    expect(verify(headers, body.replace('funded', 'fundeD'), secret)).toBe(false);
    expect(verify(headers, body, `whsec_${Buffer.from('other').toString('base64')}`)).toBe(false);
    expect(verify(headers, body, secret, Date.now() + 6 * 60_000)).toBe(false);
    expect(await deliveries()).toMatchObject([{ status: 'delivered', attempts: 1 }]);
  });

  test('failures are retried, then parked as dead, then replayed by hand with the same id', async () => {
    answer = 500;
    await fund();
    await app.dispatcher.tick();
    expect(await deliveries()).toMatchObject([{ status: 'pending', attempts: 1, lastError: 'HTTP 500' }]);
    answer = 302; // redirects count as failures too
    for (let i = 0; i < 4; i++) await app.dispatcher.tick();
    const [dead] = await deliveries();
    expect(dead).toMatchObject({ status: 'dead', attempts: 3, lastError: 'HTTP 302' });
    expect(requests).toHaveLength(3);

    const stranger = await app.signIn(accounts.stranger);
    expect(await stranger.refused('POST', `/v1/webhooks/deliveries/${dead!.id}/replay`)).toBe('not_found');

    answer = 204;
    await client.call('POST', `/v1/webhooks/deliveries/${dead!.id}/replay`);
    await app.dispatcher.tick();
    expect(await deliveries()).toMatchObject([{ status: 'delivered', attempts: 1 }]);
    expect(new Set(requests.map((r) => r.headers['webhook-id'])).size).toBe(1);
  });

  test('two dispatchers never send the same delivery', async () => {
    await fund();
    await Promise.all([app.dispatcher.tick(), app.dispatcher.tick(), app.dispatcher.tick()]);
    expect(requests).toHaveLength(1);
  });

  test('the wait between attempts grows', async () => {
    const slow = await startApp({ WEBHOOK_BACKOFF_SECONDS: '30' });
    const user = await slow.signIn(accounts.client);
    await slow.mint(accounts.client.address, 10_000_000_000n);
    await user.call('POST', '/v1/webhooks/endpoints', { url });
    const { id } = await user.call<AgreementView>('POST', '/v1/agreements', draftBody(await slow.now()));
    await user.fund(id);
    await slow.confirm();

    answer = 500;
    const waits: number[] = [];
    for (let i = 0; i < 2; i++) {
      await slow.dispatcher.tick();
      const { rows } = await slow.db.query<{ wait: number | string }>(
        'select extract(epoch from next_attempt_at - now()) as wait from webhook_deliveries',
      );
      waits.push(Number(rows[0]!.wait));
      await slow.db.query('update webhook_deliveries set next_attempt_at = now()');
    }
    expect(waits[0]).toBeGreaterThan(28);
    expect(waits[0]).toBeLessThan(37);
    expect(waits[1]).toBeGreaterThan(118);
    expect(waits[1]).toBeLessThan(145);
    await slow.stop();
  });
});

test('the example receiver accepts a signed event once and refuses the rest', async () => {
  const secret = `whsec_${Buffer.from('demo').toString('base64')}`;
  const events: string[] = [];
  const receiver = await startReceiver(
    () => secret,
    (event) => events.push(event.id),
  );
  const body = JSON.stringify({ id: 'evt_1', type: 'agreement.funded' });
  const headers = signedHeaders(secret, 'evt_1', body);
  expect(await post(receiver.url, headers, body, undefined)).toBe(204);
  expect(await post(receiver.url, headers, body, undefined)).toBe(204);
  expect(await post(receiver.url, headers, `${body} `, undefined)).toBe(401);
  expect(events).toEqual(['evt_1']);
  receiver.stop();
});

describe('targets inside the network', () => {
  test.each([
    ['http://merchant.example/hook', 'https'],
    ['https://user:pass@merchant.example/hook', 'credentials'],
    ['https://merchant.example:6379/', 'port'],
    ['https://127.0.0.1/', 'host name'],
    ['https://2130706433/', 'host name'], // 127.0.0.1 as a number
    ['https://[::1]/', 'host name'],
  ])('refuses %s', (url, problem) => {
    expect(urlProblem(url)).toContain(problem);
  });
  test('allows an ordinary https URL', () => {
    expect(urlProblem('https://merchant.example/hook')).toBeNull();
  });

  const lookupOf = (...answers: string[]) =>
    publicOnlyLookup((_, done) => {
      const address = answers.length > 1 ? answers.shift()! : answers[0]!;
      done(null, [{ address, family: address.includes(':') ? 6 : 4 }]);
    });

  test.each([
    '127.0.0.1',
    '10.0.0.5',
    '169.254.169.254',
    '100.64.0.1',
    '::1',
    'fd00::1',
    '::ffff:10.0.0.5',
    '0.0.0.0',
  ])('never connects to a name that resolves to %s', async (address) => {
    await expect(post('https://merchant.example/', {}, '{}', lookupOf(address))).rejects.toThrow(
      'private address',
    );
  });

  test('a name that turns private after the first lookup is still refused', async () => {
    let hits = 0;
    const internal = createServer((_, response) => (hits++, response.end()));
    await new Promise<void>((resolve) => internal.listen(0, '127.0.0.1', resolve));
    const { port } = internal.address() as AddressInfo;

    const rebinding = lookupOf('93.184.216.34', '127.0.0.1');
    await new Promise<void>((resolve) => rebinding('rebind.example', { all: true }, () => resolve()));
    await expect(post(`http://rebind.example:${port}/`, {}, '{}', rebinding)).rejects.toThrow(
      'private address',
    );
    expect(hits).toBe(0);
    internal.close();
  });

  test('production refuses to start with private targets allowed', () => {
    const env = {
      NODE_ENV: 'production',
      WEB_ORIGIN: 'https://escrow.example',
      ESCROW_ADDRESS: accounts.owner.address,
      WEBHOOK_SIGNING_KEY: 'x'.repeat(32),
    };
    expect(loadConfig(env).CONFIRMATIONS).toBe(12);
    expect(() => loadConfig({ ...env, WEBHOOK_ALLOW_PRIVATE_TARGETS: 'true' })).toThrow('local use only');
  });
});
