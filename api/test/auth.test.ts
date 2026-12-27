import { accounts, deploy } from '@usdc-escrow/contracts/local';
import { getAddress } from 'viem';
import type { SiweMessage } from 'viem/siwe';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { startApp, type TestApp } from './harness.js';
import { postSignIn, siweMessage } from './user.js';

const { client, stranger } = accounts;
let app: TestApp;
beforeAll(async () => {
  app = await startApp();
});
afterAll(() => app.stop());

test('signs in with a cookie scripts cannot read, and out again', async () => {
  const message = await siweMessage(app.baseUrl, client.address);
  const response = await postSignIn(app.baseUrl, message, await client.signMessage({ message }));
  expect(response.status).toBe(200);
  expect(response.headers.getSetCookie()[0]).toMatch(/^session=[\w-]{43};.*HttpOnly; SameSite=Lax/);

  const user = await app.signIn(client);
  expect(await user.call('GET', '/v1/auth/me')).toEqual({ address: client.address });
  await user.call('POST', '/v1/auth/sign-out');
  expect(await user.refused('GET', '/v1/auth/me')).toBe('signed_out');
});

test('a signed message works once', async () => {
  const message = await siweMessage(app.baseUrl, client.address);
  const signature = await client.signMessage({ message });
  expect((await postSignIn(app.baseUrl, message, signature)).status).toBe(200);
  const replay = await postSignIn(app.baseUrl, message, signature);
  expect(replay.status).toBe(401);
  expect(await replay.json()).toMatchObject({
    code: 'sign_in_rejected',
    detail: expect.stringContaining('nonce') as string,
  });
});

test.each<[string, Partial<SiweMessage>, string]>([
  ['another domain', { domain: 'evil.example' }, 'another site'],
  ['another uri', { uri: 'https://evil.example' }, 'another site'],
  ['another chain', { chainId: 1 }, 'another chain'],
  ['no expiry', { expirationTime: undefined }, 'incomplete'],
  ['an expiry in the past', { expirationTime: new Date(Date.now() - 1000) }, 'expired'],
  ['a start in the future', { notBefore: new Date(Date.now() + 60_000) }, 'expired'],
  ['an old message', { issuedAt: new Date(Date.now() - 3_600_000) }, 'just now'],
  ['a made-up nonce', { nonce: 'aaaaaaaaaaaaaaaaa' }, 'nonce'],
])('refuses %s', async (_, changes, reason) => {
  const message = await siweMessage(app.baseUrl, client.address, changes);
  const response = await postSignIn(app.baseUrl, message, await client.signMessage({ message }));
  expect(response.status).toBe(401);
  expect(((await response.json()) as { detail: string }).detail).toContain(reason);
});

test("refuses someone else's signature, and that burns the nonce", async () => {
  const message = await siweMessage(app.baseUrl, client.address);
  expect((await postSignIn(app.baseUrl, message, await stranger.signMessage({ message }))).status).toBe(401);
  expect((await postSignIn(app.baseUrl, message, await client.signMessage({ message }))).status).toBe(401);
});

test('a smart-contract wallet can sign in through its owner', async () => {
  const wallet = await deploy(app.chain, 'mocks/MockWallet', [client.address]);
  let message = await siweMessage(app.baseUrl, wallet);
  expect((await postSignIn(app.baseUrl, message, await stranger.signMessage({ message }))).status).toBe(401);
  message = await siweMessage(app.baseUrl, wallet);
  const response = await postSignIn(app.baseUrl, message, await client.signMessage({ message }));
  expect(await response.json()).toEqual({ address: getAddress(wallet) });
});

test('changes must come from the web app, and need a session', async () => {
  const user = await app.signIn(client);
  const forged = await user.request('POST', '/v1/withdrawals', undefined, { origin: 'https://evil.example' });
  expect(await forged.json()).toMatchObject({ status: 403, code: 'wrong_origin' });
  expect((await fetch(`${app.baseUrl}/v1/agreements`)).status).toBe(401);
});

test('repeated sign-ins are slowed down', async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 25; i++) statuses.push((await postSignIn(app.baseUrl, 'x', '0x00')).status);
  expect(statuses.at(-1)).toBe(429);
});
