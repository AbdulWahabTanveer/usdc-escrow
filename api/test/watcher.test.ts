import { accounts } from '@usdc-escrow/contracts/local';
import { escrowAbi } from '@usdc-escrow/contracts/abi';
import { encodeFunctionData, type Hex } from 'viem';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { CONFIRMATIONS, draftBody, startApp, type TestApp } from './harness.js';
import type { AgreementView, User } from './user.js';

let app: TestApp;
let client: User;
let payee: User;
beforeAll(async () => {
  app = await startApp();
  client = await app.signIn(accounts.client);
  payee = await app.signIn(accounts.payee);
  await app.mint(accounts.client.address, 1_000_000_000_000n);
  await client.call('POST', '/v1/webhooks/endpoints', { url: 'http://127.0.0.1:9/' });
});
afterAll(() => app.stop());

const draft = async () => client.call<AgreementView>('POST', '/v1/agreements', draftBody(await app.now()));
const count = async (table: string) =>
  Number((await app.db.query<{ n: string }>(`select count(*) as n from ${table}`)).rows[0]!.n);

test('waits for the configured number of confirmations', async () => {
  const { id } = await draft();
  await client.fund(id);
  for (let confirmations = 1; confirmations < CONFIRMATIONS; confirmations++) {
    await app.watcher.tick();
    expect((await client.agreement(id)).status).toBe('draft');
    await app.chain.mine({ blocks: 1 });
  }
  await app.watcher.tick();
  expect((await client.agreement(id)).status).toBe('active');
});

test('a payment that a reorg drops before confirmation never counts', async () => {
  const { id } = await draft();
  await app.confirm();
  const webhooks = await count('webhook_deliveries');

  const fork = await app.chain.snapshot();
  await client.fund(id);
  await app.watcher.tick();
  await app.chain.revert({ id: fork }); // the block with the payment is gone
  await app.chain.mine({ blocks: CONFIRMATIONS + 2 });
  await app.watcher.tick();
  expect(app.watcher.problem).toBeNull();
  expect((await client.agreement(id)).status).toBe('draft');
  expect(await count('webhook_deliveries')).toBe(webhooks);

  // The client pays again on the new chain and it goes through as usual.
  await client.fund(id);
  await app.confirm();
  expect((await client.agreement(id)).status).toBe('active');
});

test('events seen twice change nothing and send nothing', async () => {
  const { id } = await draft();
  await client.fund(id);
  await payee.send(await sendableStart(id));
  await app.confirm();
  const before = [await count('chain_events'), await count('webhook_deliveries'), await client.agreement(id)];

  await app.db.query('delete from watcher_cursor');
  await app.watcher.tick();
  await Promise.all([app.watcher.tick(), app.watcher.tick()]);
  expect([
    await count('chain_events'),
    await count('webhook_deliveries'),
    await client.agreement(id),
  ]).toEqual(before);
});

test('stops, and says so, when a reorg goes deeper than the confirmations', async () => {
  const fork = await app.chain.snapshot();
  const { id } = await draft();
  await client.fund(id);
  await app.confirm();
  await app.chain.revert({ id: fork });
  await app.chain.mine({ blocks: CONFIRMATIONS + 10, interval: 7 });
  await app.watcher.tick();
  expect(app.watcher.problem).toContain('deeper than 3 confirmations');
  expect((await fetch(`${app.baseUrl}/health/ready`)).status).toBe(503);
  await app.db.query('delete from watcher_cursor'); // what an operator would do after checking
  await app.confirm();
});

test('a terms hash funded on chain with other terms is not taken for the draft', async () => {
  const { id, termsHash } = await draft();
  const terms = {
    payee: accounts.stranger.address,
    arbiter: accounts.arbiter.address,
    termsHash,
    reviewWindow: 7 * 86_400,
    maxFeeBps: 100,
    milestones: [{ amount: 1n, startBy: (await app.now()) + 86_400 }],
  };
  await client.act(id, 'approve');
  const hash: Hex = await app.chain.writeContract({
    address: app.escrow,
    abi: escrowAbi,
    functionName: 'createAgreement',
    args: [terms],
    account: accounts.client,
  });
  await app.chain.waitForTransactionReceipt({ hash });
  await app.confirm();
  expect((await client.agreement(id)).status).toBe('draft');
});

/** Start before the watcher has seen the funding, straight against the contract. */
async function sendableStart(id: string) {
  const { termsHash } = await client.agreement(id);
  const onchainId = await app.chain.readContract({
    address: app.escrow,
    abi: escrowAbi,
    functionName: 'agreementByTerms',
    args: [accounts.client.address, termsHash],
  });
  const data = encodeFunctionData({ abi: escrowAbi, functionName: 'startMilestone', args: [onchainId, 0n] });
  return { chainId: 31337, to: app.escrow, data, value: '0x0' } as const;
}
