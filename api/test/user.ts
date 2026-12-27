import type { LocalChain } from '@usdc-escrow/contracts/local';
import type { Address, Hex, LocalAccount, TypedDataDefinition } from 'viem';
import { createSiweMessage, type SiweMessage } from 'viem/siwe';
import type { AgreementsService } from '../src/agreements/agreements.service.js';
import type { PreparedTransaction } from '../src/chain.js';

export const WEB_ORIGIN = 'http://localhost:3200';
export type AgreementView = Awaited<ReturnType<AgreementsService['view']>>;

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
  private readonly baseUrl: string;
  private readonly chain: LocalChain;
  private readonly account: LocalAccount;
  private readonly cookie: string;

  private constructor(baseUrl: string, chain: LocalChain, account: LocalAccount, cookie: string) {
    this.baseUrl = baseUrl;
    this.chain = chain;
    this.account = account;
    this.cookie = cookie;
  }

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
