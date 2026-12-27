import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { accounts, connect, deployEscrow, type LocalChain } from '@usdc-escrow/contracts/local';
import { usdcAbi } from '@usdc-escrow/contracts/abi';
import pg from 'pg';
import type { Address, Hex, LocalAccount, TypedDataDefinition } from 'viem';
import { createSiweMessage, type SiweMessage } from 'viem/siwe';
import { inject } from 'vitest';
import type { AgreementsService } from '../src/agreements/agreements.service.js';
import type { PreparedTransaction } from '../src/chain.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import { Watcher } from '../src/watcher/watcher.js';
import { Dispatcher } from '../src/webhooks/dispatcher.js';

export const WEB_ORIGIN = 'http://localhost:3200';
export const CONFIRMATIONS = 3;
export type AgreementView = Awaited<ReturnType<AgreementsService['view']>>;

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

export async function siweMessage(baseUrl: string, address: Address, changes: Partial<SiweMessage> = {}) {
  const response = await fetch(`${baseUrl}/v1/auth/nonce`, { method: 'POST' });
  const { nonce } = (await response.json()) as { nonce: string };
  return createSiweMessage({
    address,
    nonce,
    domain: 'localhost:3200',
    uri: WEB_ORIGIN,
    chainId: 31337,
    version: '1',
    issuedAt: new Date(),
    expirationTime: new Date(Date.now() + 300_000),
    ...changes,
  });
}

/** Someone with a wallet and a session, using the API the way the page does. */
export class User {
  private constructor(
    private readonly baseUrl: string,
    private readonly chain: LocalChain,
    private readonly account: LocalAccount,
    private readonly cookie: string,
  ) {}

  static async signIn(baseUrl: string, chain: LocalChain, account: LocalAccount): Promise<User> {
    const message = await siweMessage(baseUrl, account.address);
    const response = await postSignIn(baseUrl, message, await account.signMessage({ message }));
    if (!response.ok) throw new Error(await response.text());
    return new User(baseUrl, chain, account, response.headers.getSetCookie()[0]!.split(';')[0]!);
  }

  request(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    return fetch(this.baseUrl + path, {
      method,
      headers: { cookie: this.cookie, 'content-type': 'application/json', origin: WEB_ORIGIN, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.request(method, path, body);
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** The `code` and `contractError` of a request that should fail. */
  async refused(method: string, path: string, body?: unknown): Promise<string> {
    const response = await this.request(method, path, body);
    if (response.ok) throw new Error(`${method} ${path} should have failed`);
    const problem = (await response.json()) as { code: string; contractError?: string };
    return problem.contractError ?? problem.code;
  }

  agreement(id: string): Promise<AgreementView> {
    return this.call('GET', `/v1/agreements/${id}`);
  }

  /** Prepare through the API, sign and send from the wallet. */
  async act(id: string, action: string, more: object = {}): Promise<Hex> {
    return this.send(await this.call('POST', `/v1/agreements/${id}/transactions`, { action, ...more }));
  }

  async send({ to, data }: PreparedTransaction): Promise<Hex> {
    const hash = await this.chain.sendTransaction({ account: this.account, to, data });
    const { status } = await this.chain.waitForTransactionReceipt({ hash });
    if (status !== 'success') throw new Error(`reverted: ${hash}`);
    return hash;
  }

  async sign(typedData: TypedDataDefinition): Promise<Hex> {
    return this.account.signTypedData(typedData);
  }

  /** Signs an EIP-2612 permit and creates the agreement in one transaction. */
  async fund(id: string): Promise<Hex> {
    const permit = await this.call<TypedDataDefinition>('POST', `/v1/agreements/${id}/permit`);
    const deadline = Number((permit.message as { deadline: string }).deadline);
    return this.act(id, 'create', { permit: { deadline, signature: await this.sign(permit) } });
  }
}

export function postSignIn(baseUrl: string, message: string, signature: Hex): Promise<Response> {
  return fetch(`${baseUrl}/v1/auth/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message, signature }),
  });
}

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
