import { accounts } from '@usdc-escrow/contracts/local';
import { escrowAbi, usdcAbi } from '@usdc-escrow/contracts/abi';
import { keccak256, stringToBytes, type TypedDataDefinition } from 'viem';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { draftBody, startApp, type TestApp } from './harness.js';
import type { AgreementView, User } from './user.js';

const DAY = 86_400;
let app: TestApp;
let client: User;
let payee: User;
let arbiter: User;

beforeAll(async () => {
  app = await startApp();
  client = await app.signIn(accounts.client);
  payee = await app.signIn(accounts.payee);
  arbiter = await app.signIn(accounts.arbiter);
  await app.mint(accounts.client.address, 1_000_000_000_000n);
});
afterAll(() => app.stop());

const draft = async (changes: object = {}) =>
  client.call<AgreementView>('POST', '/v1/agreements', draftBody(await app.now(), changes));

async function funded(): Promise<string> {
  const { id } = await draft();
  await client.fund(id);
  await app.confirm();
  return id;
}

const balanceOf = (user: keyof typeof accounts) =>
  app.chain.readContract({
    address: app.usdc,
    abi: usdcAbi,
    functionName: 'balanceOf',
    args: [accounts[user].address],
  });

test('drafts terms, funds them with one permit and pays out on release', async () => {
  const { id, terms, termsHash } = await draft();
  expect(keccak256(stringToBytes(terms))).toBe(termsHash);

  await client.fund(id);
  expect((await client.agreement(id)).status).toBe('draft'); // one confirmation is not enough
  await app.confirm();
  let view = await payee.agreement(id);
  expect(view).toMatchObject({ status: 'active', milestones: [{ state: 'funded' }, { state: 'funded' }] });
  const onchain = await app.chain.readContract({
    address: app.escrow,
    abi: escrowAbi,
    functionName: 'getAgreement',
    args: [BigInt(view.onchainId!)],
  });
  expect(onchain.termsHash).toBe(termsHash);

  await payee.act(id, 'start', { milestone: 0 });
  await payee.act(id, 'deliver', { milestone: 0 });
  await client.act(id, 'release', { milestone: 0 });
  await client.act(id, 'release', { milestone: 1 });
  await app.confirm();
  view = await client.agreement(id);
  expect(view.status).toBe('completed');
  expect(view.milestones[1]).toMatchObject({
    state: 'released',
    payeeAmount: '495495000',
    clientAmount: '0',
  });
  expect(view.activity.map((a) => a.event).reverse()).toEqual([
    'AgreementCreated',
    'MilestoneStarted',
    'MilestoneDelivered',
    'MilestoneReleased',
    'MilestoneReleased',
  ]);

  const before = await balanceOf('payee');
  await payee.send(await payee.call('POST', '/v1/withdrawals'));
  expect((await balanceOf('payee')) - before).toBe(1_485_495_000n);
});

test('funds with approve for wallets that cannot sign a permit', async () => {
  const { id } = await draft();
  expect(await client.refused('POST', `/v1/agreements/${id}/transactions`, { action: 'create' })).toBe(
    'ERC20InsufficientAllowance',
  );
  await client.act(id, 'approve');
  await client.act(id, 'create');
  await app.confirm();
  expect(await client.refused('POST', `/v1/agreements/${id}/transactions`, { action: 'create' })).toBe(
    'already_funded',
  );
});

test('the payee claims after the client stays silent through the review window', async () => {
  const id = await funded();
  await payee.act(id, 'start', { milestone: 0 });
  await payee.act(id, 'deliver', { milestone: 0 });
  await app.confirm();
  const { reviewWindow, milestones } = await payee.agreement(id);
  expect(milestones[0]!.actBy).toBeGreaterThan((await app.now()) + reviewWindow - 60);

  const claim = { action: 'claim', milestone: 0 };
  expect(await payee.refused('POST', `/v1/agreements/${id}/transactions`, claim)).toBe('ReviewWindowOpen');
  await app.waitOnChain(7 * DAY + 1);
  expect(
    await client.refused('POST', `/v1/agreements/${id}/transactions`, { action: 'dispute', milestone: 0 }),
  ).toBe('ReviewWindowClosed');
  await payee.act(id, 'claim', { milestone: 0 });
  await app.confirm();
  expect((await client.agreement(id)).milestones[0]).toMatchObject({ state: 'released', actBy: null });
});

test('the arbiter splits a dispute while the other milestone carries on', async () => {
  const id = await funded();
  await payee.act(id, 'start', { milestone: 0 });
  await client.act(id, 'dispute', { milestone: 0 });
  await client.act(id, 'release', { milestone: 1 });
  await app.confirm();
  expect((await arbiter.agreement(id)).milestones.map((m) => m.state)).toEqual(['disputed', 'released']);

  const resolve = { action: 'resolve', milestone: 0, payeeAmount: '250.5' };
  expect(await client.refused('POST', `/v1/agreements/${id}/transactions`, resolve)).toBe('NotAuthorized');
  await arbiter.act(id, 'resolve', { milestone: 0, payeeAmount: '250.5' });
  await app.confirm();
  const view = await client.agreement(id);
  expect(view.milestones[0]).toMatchObject({
    state: 'resolved',
    payeeAmount: '247995000',
    clientAmount: '749500000',
  });
  expect(view.status).toBe('completed');
});

test('both sides cancel with one signature and one transaction', async () => {
  const id = await funded();
  const url = `/v1/agreements/${id}/cancel-offer`;
  const offer = async (payeeAmount: string) => {
    const typedData = await payee.call<TypedDataDefinition>('POST', `${url}/typed-data`, {
      payeeAmount,
    });
    const deadline = Number((typedData.message as { deadline: string }).deadline);
    return { payeeAmount, deadline, signature: await payee.sign(typedData) };
  };

  const signed = await offer('100');
  expect(await payee.refused('POST', url, { ...signed, payeeAmount: '101' })).toBe('invalid_signature');
  expect(await client.refused('POST', url, signed)).toBe('invalid_signature');
  await payee.call('POST', url, signed);

  // Starting work voids what was signed before it, on chain and in our copy.
  await payee.act(id, 'start', { milestone: 0 });
  expect(await client.refused('POST', `/v1/agreements/${id}/transactions`, { action: 'cancel' })).toBe(
    'InvalidSignature',
  );
  await app.confirm();
  expect((await client.agreement(id)).cancelOffer).toBeNull();

  await payee.call('POST', url, await offer('200'));
  expect((await client.agreement(id)).cancelOffer).toMatchObject({ payeeAmount: '200000000' });
  await client.act(id, 'cancel');
  await app.confirm();
  expect(await client.agreement(id)).toMatchObject({ status: 'cancelled', cancelOffer: null });
});

test('the client gets unstarted milestones back after their deadline', async () => {
  const id = await funded();
  await app.waitOnChain(10 * DAY + 60);
  await client.act(id, 'refund', { milestone: 0 });
  await app.confirm();
  expect((await client.agreement(id)).milestones[0]).toMatchObject({
    state: 'refunded',
    clientAmount: '1000000000',
  });
});

test('people outside an agreement cannot tell it exists', async () => {
  const { id } = await draft();
  const stranger = await app.signIn(accounts.stranger);
  expect(await stranger.refused('GET', `/v1/agreements/${id}`)).toBe('not_found');
  expect(await stranger.refused('POST', `/v1/agreements/${id}/permit`)).toBe('not_found');
  expect(await stranger.call('GET', '/v1/agreements')).toEqual([]);
  expect(await payee.refused('POST', `/v1/agreements/${id}/permit`)).toBe('not_the_client');
});

test.each([
  ['a payee who is also the client', { payee: accounts.client.address }],
  ['a bad checksum', { payee: accounts.payee.address.replace('C', 'c') }],
  [
    'too many decimals',
    { milestones: [{ title: 'x', amount: '1.0000001', startBy: '2100-01-01T00:00:00Z' }] },
  ],
  ['an amount as a number', { milestones: [{ title: 'x', amount: 5, startBy: '2100-01-01T00:00:00Z' }] }],
  [
    'a start deadline in the past',
    { milestones: [{ title: 'x', amount: '5', startBy: '2020-01-01T00:00:00Z' }] },
  ],
  ['no milestones', { milestones: [] }],
  ['a review window over 30 days', { reviewDays: 31 }],
])('refuses a draft with %s', async (_, changes) => {
  expect(await client.refused('POST', '/v1/agreements', draftBody(await app.now(), changes))).toBe(
    'invalid_request',
  );
});

test('publishes its OpenAPI document and health', async () => {
  const spec = (await (await fetch(`${app.baseUrl}/docs-json`)).json()) as {
    paths: Record<string, { post: { requestBody: { content: Record<string, { schema: object }> } } }>;
  };
  const body = spec.paths['/v1/agreements']!.post.requestBody.content['application/json']!.schema;
  expect(JSON.stringify(body)).toContain('reviewDays');
  await app.confirm();
  expect(await (await fetch(`${app.baseUrl}/health/ready`)).json()).toMatchObject({ status: 'ok' });
});
