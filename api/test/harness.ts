import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { accounts, connect, deployEscrow } from '@usdc-escrow/contracts/local';
import { usdcAbi } from '@usdc-escrow/contracts/abi';
import pg from 'pg';
import type { Address, LocalAccount } from 'viem';
import { inject } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import { Watcher } from '../src/watcher/watcher.js';
import { Dispatcher } from '../src/webhooks/dispatcher.js';
import { User } from './user.js';

export const CONFIRMATIONS = 3;

/** In memory by default. CI also runs everything on a real Postgres, one schema per app. */
async function freshDatabase(): Promise<string> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return 'pglite:';
  const schema = `test_${randomUUID().replaceAll('-', '')}`;
  const client = new pg.Client(url);
  await client.connect();
  await client.query(`create schema ${schema}`);
  await client.end();
  return `${url}?options=${encodeURIComponent(`-c search_path=${schema}`)}`;
}

/** A fresh database, token and escrow with the real app in front of them. */
export async function startApp(env: Record<string, string> = {}) {
  const chain = connect(inject('rpcUrl'));
  const contracts = await deployEscrow(chain);
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: await freshDatabase(),
    RPC_URL: inject('rpcUrl'),
    ESCROW_ADDRESS: contracts.escrow,
    ESCROW_DEPLOY_BLOCK: String(contracts.block),
    CONFIRMATIONS: String(CONFIRMATIONS),
    BACKGROUND_JOBS: 'false',
    WEBHOOK_SIGNING_KEY: 'test-key-that-is-32-characters-long',
    WEBHOOK_ALLOW_PRIVATE_TARGETS: 'true',
    WEBHOOK_MAX_ATTEMPTS: '3',
    WEBHOOK_BACKOFF_SECONDS: '0',
    ...env,
  });
  const app = await createApp(config);
  await app.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  const db = app.get(Db);
  const watcher = app.get(Watcher);

  return {
    ...contracts,
    chain,
    db,
    watcher,
    baseUrl,
    dispatcher: app.get(Dispatcher),
    signIn: (account: LocalAccount) => User.signIn(baseUrl, chain, account),
    async now() {
      return Number((await chain.getBlock()).timestamp);
    },
    async waitOnChain(seconds: number) {
      await chain.increaseTime({ seconds });
      await chain.mine({ blocks: 1 });
    },
    /** Mines enough blocks to confirm everything so far and lets the watcher read them. */
    async confirm() {
      await chain.mine({ blocks: CONFIRMATIONS - 1 });
      await watcher.tick();
      if (watcher.problem) throw new Error(watcher.problem);
    },
    async mint(to: Address, amount: bigint) {
      const { usdc } = contracts;
      await chain.writeContract({
        address: usdc,
        abi: usdcAbi,
        functionName: 'mint',
        args: [to, amount],
        account: accounts.owner,
      });
    },
    stop: () => app.close(),
  };
}
export type TestApp = Awaited<ReturnType<typeof startApp>>;

export function draftBody(chainTime: number, changes: object = {}) {
  const startBy = new Date((chainTime + 10 * 86_400) * 1000).toISOString();
  return {
    title: 'Storefront rebuild',
    description: 'Demo data.',
    payee: accounts.payee.address,
    arbiter: accounts.arbiter.address,
    reviewDays: 7,
    milestones: [
      { title: 'Design', amount: '1000', startBy },
      { title: 'Build', amount: '500.50', startBy },
    ],
    ...changes,
  };
}
