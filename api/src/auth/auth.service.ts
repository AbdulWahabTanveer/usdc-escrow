import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Address, Hex } from 'viem';
import { generateSiweNonce, parseSiweMessage } from 'viem/siwe';
import { Chain } from '../chain.js';
import { CONFIG, type Config } from '../config.js';
import { Db } from '../db.js';
import { ApiError } from '../errors.js';

const MESSAGE_LIFETIME_MS = 10 * 60_000;
const CLOCK_SKEW_MS = 60_000;
export const SESSION_HOURS = 12;

@Injectable()
export class AuthService {
  readonly cookieName: string;

  constructor(
    private readonly db: Db,
    private readonly chain: Chain,
    @Inject(CONFIG) private readonly config: Config,
  ) {
    this.cookieName = config.NODE_ENV === 'production' ? '__Host-session' : 'session';
  }

  async createNonce(): Promise<string> {
    const nonce = generateSiweNonce();
    await this.db.query('delete from login_nonces where expires_at < now()');
    await this.db.query(`insert into login_nonces values ($1, now() + interval '10 minutes')`, [nonce]);
    return nonce;
  }

  /** Checks an EIP-4361 message and returns a session token for the address that signed it. */
  async signIn(message: string, signature: Hex): Promise<{ token: string; address: Address }> {
    const fields = parseSiweMessage(message);
    const { address, nonce, issuedAt, expirationTime, notBefore } = fields;
    const web = new URL(this.config.WEB_ORIGIN);
    const now = Date.now();

    if (!address || !nonce || !issuedAt || !expirationTime || !fields.uri)
      throw reject('message is incomplete');
    if (
      fields.domain !== web.host ||
      !URL.canParse(fields.uri) ||
      new URL(fields.uri).origin !== web.origin
    ) {
      throw reject('message is for another site');
    }
    if (fields.scheme && `${fields.scheme}:` !== web.protocol) throw reject('message is for another site');
    if (fields.chainId !== this.config.CHAIN_ID) throw reject('message is for another chain');
    if (issuedAt.getTime() > now + CLOCK_SKEW_MS || issuedAt.getTime() < now - MESSAGE_LIFETIME_MS) {
      throw reject('message was not issued just now');
    }
    if (expirationTime.getTime() <= now || (notBefore && notBefore.getTime() > now)) {
      throw reject('message has expired or is not valid yet');
    }

    // Used up before the signature is checked: a nonce gets one try, right or wrong.
    const { rows } = await this.db.query(
      'delete from login_nonces where nonce = $1 and expires_at > now() returning nonce',
      [nonce],
    );
    if (rows.length === 0) throw reject('nonce is unknown or already used');

    // Covers plain keys, deployed contract wallets (EIP-1271) and undeployed ones (EIP-6492).
    const valid = await this.chain.client.verifySiweMessage({ message, signature });
    if (!valid) throw reject('signature does not match');

    const token = randomBytes(32).toString('base64url');
    await this.db.query('delete from sessions where expires_at < now()');
    await this.db.query(`insert into sessions values ($1, $2, now() + make_interval(hours => $3))`, [
      sha256(token),
      address,
      SESSION_HOURS,
    ]);
    return { token, address };
  }

  async sessionAddress(token: string): Promise<Address | undefined> {
    const { rows } = await this.db.query<{ address: Address }>(
      'select address from sessions where token_hash = $1 and expires_at > now()',
      [sha256(token)],
    );
    return rows[0]?.address;
  }

  async signOut(token: string): Promise<void> {
    await this.db.query('delete from sessions where token_hash = $1', [sha256(token)]);
  }
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const reject = (why: string) => new ApiError(401, 'sign_in_rejected', `Sign-in rejected: ${why}.`);
