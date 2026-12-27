// `npm run demo`: a local chain, both contracts, the API, a webhook receiver and the page, with a few
// agreements already under way. Everything is in memory and gone when you stop it.
import { startReceiver } from '../api/examples/webhook-receiver.ts';
import { User, type AgreementView } from '../api/test/user.ts';
import { usdcAbi } from '../contracts/abi/index.js';
import { accounts, connect, deployEscrow, startLocalChain } from '../contracts/local.ts';
import { createServer } from 'vite';

const DAY = 86_400;
const CONFIRMATIONS = 3;
const API = 'http://127.0.0.1:4200';

// The chain starts twelve days ago, so the seeded agreements have a past and the clock ends up at now.
const { rpcUrl, stop: stopChain } = await startLocalChain({
  port: 8547,
  startAt: new Date(Date.now() - 12 * DAY * 1000),
  blockIntervalMs: 2000,
});
const chain = connect(rpcUrl);
const { usdc, escrow, block } = await deployEscrow(chain);

const { createApp } = await import('../api/dist/app.js');
const { loadConfig } = await import('../api/dist/config.js');
const api = await createApp(
  loadConfig({
    ESCROW_ADDRESS: escrow,
    ESCROW_DEPLOY_BLOCK: String(block),
    CONFIRMATIONS: String(CONFIRMATIONS),
    POLL_INTERVAL_MS: '500',
    WEBHOOK_SIGNING_KEY: 'local-demo-key-not-for-production-use',
    WEBHOOK_ALLOW_PRIVATE_TARGETS: 'true',
  }),
);
await api.listen(4200, '127.0.0.1');

const client = await User.signIn(API, chain, accounts.client);
const payee = await User.signIn(API, chain, accounts.payee);
let secret = '';
const receiver = await startReceiver(
  () => secret,
  (event) => console.log(`webhook  ${event.type}`),
);
({ secret } = await client.call<{ secret: string }>('POST', '/v1/webhooks/endpoints', { url: receiver.url }));

await seed();

process.env.VITE_ESCROW_ADDRESS = escrow;
process.env.VITE_LOCAL_WALLETS = JSON.stringify({
  client: accounts.client.address,
  payee: accounts.payee.address,
  arbiter: accounts.arbiter.address,
});
const page = await createServer({ root: 'web', logLevel: 'warn' });
await page.listen();

console.log(`
Page      http://localhost:3200   sign in as the local client, payee or arbiter
API docs  ${API}/docs
Chain     ${rpcUrl}   escrow ${escrow}

Ctrl+C stops everything.`);

process.once('SIGINT', () => {
  receiver.stop();
  void Promise.all([page.close(), api.close(), stopChain()]).then(() => process.exit());
});

async function seed() {
  for (const { address } of [accounts.client, accounts.payee]) {
    const hash = await chain.writeContract({
      address: usdc,
      abi: usdcAbi,
      functionName: 'mint',
      args: [address, 25_000_000_000n],
      account: accounts.owner,
    });
    await chain.waitForTransactionReceipt({ hash });
  }

  const photos = await fund('Product photography', 'Forty product shots, edited, on white.', [
    ['Shoot and edits', '850', 5],
  ]);
  await payee.act(photos, 'start', { milestone: 0 });
  await payee.act(photos, 'deliver', { milestone: 0 });

  const app = await fund('Delivery app beta', 'Android beta for the drivers, with offline route lists.', [
    ['Route list', '1200', 5],
    ['Proof of delivery', '1800', 5],
  ]);
  await payee.act(app, 'start', { milestone: 0 });
  await payee.act(app, 'start', { milestone: 1 });
  await payee.act(app, 'deliver', { milestone: 0 });
  await client.act(app, 'release', { milestone: 0 });

  await later(8 * DAY);
  await payee.act(photos, 'claim', { milestone: 0 }); // seven silent days have passed
  await payee.act(app, 'deliver', { milestone: 1 });
  await client.act(app, 'dispute', { milestone: 1 });

  const shop = await fund(
    'Storefront rebuild',
    'New storefront for Juniper Lane, a made-up shop: catalogue, checkout and a handover week.',
    [
      ['Design and prototype', '1500', 3],
      ['Catalogue and search', '2400', 6],
      ['Checkout', '2100', 12],
      ['Launch and handover', '900', 20],
    ],
  );
  await payee.act(shop, 'start', { milestone: 0 });
  await payee.act(shop, 'deliver', { milestone: 0 });
  await client.act(shop, 'release', { milestone: 0 });
  await later(2 * DAY);
  await payee.act(shop, 'start', { milestone: 1 });
  await payee.act(shop, 'deliver', { milestone: 1 });
  await payee.act(shop, 'start', { milestone: 2 });

  await later(Date.now() / 1000 - (await now()));
}

async function fund(title: string, description: string, milestones: [string, string, number][]) {
  const time = await now();
  const { id } = await client.call<AgreementView>('POST', '/v1/agreements', {
    title,
    description,
    payee: accounts.payee.address,
    arbiter: accounts.arbiter.address,
    reviewDays: 7,
    milestones: milestones.map(([name, amount, days]) => ({
      title: name,
      amount,
      startBy: new Date((time + days * DAY) * 1000).toISOString(),
    })),
  });
  await client.fund(id);
  await chain.mine({ blocks: CONFIRMATIONS });
  while ((await client.agreement(id)).status === 'draft') await new Promise((done) => setTimeout(done, 200));
  return id;
}

async function now() {
  return Number((await chain.getBlock()).timestamp);
}

async function later(seconds: number) {
  await chain.increaseTime({ seconds: Math.floor(seconds) });
  await chain.mine({ blocks: 1 });
}
