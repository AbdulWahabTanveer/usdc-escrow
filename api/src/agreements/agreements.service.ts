import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { keccak256, parseSignature, stringToBytes, type Address, type Hex } from 'viem';
import { Chain, type PreparedTransaction } from '../chain.js';
import { Db, type Row } from '../db.js';
import { ApiError } from '../errors.js';
import type { Action, NewAgreement } from './requests.js';
import { cancelTypedData, permitTypedData } from './typed-data.js';

/** What the two sides agree to. Its JSON text is hashed and the hash goes on chain. */
export interface Terms {
  version: 1;
  id: string;
  chainId: number;
  escrow: Address;
  title: string;
  description: string;
  client: Address;
  payee: Address;
  arbiter: Address;
  reviewWindow: number;
  feeBps: number;
  milestones: { title: string; amount: string; startBy: number }[];
}

export interface AgreementRow {
  id: string;
  status: 'draft' | 'active' | 'completed' | 'cancelled';
  client: Address;
  payee: Address;
  arbiter: Address;
  terms: string;
  terms_hash: Hex;
  onchain_id: string | null;
}

interface MilestoneRow {
  index: number;
  title: string;
  amount: string;
  start_by: string | number;
  state: string;
  act_by: string | number | null;
  payee_amount: string | null;
  client_amount: string | null;
}

interface OfferRow {
  signer: Address;
  payee_amount: string;
  client_amount: string;
  deadline: string | number;
  signature: Hex;
}

const PERMIT_LIFETIME = 3600;
const CANCEL_OFFER_LIFETIME = 3 * 86_400;

@Injectable()
export class AgreementsService {
  constructor(
    private readonly db: Db,
    private readonly chain: Chain,
  ) {}

  async draft(client: Address, input: NewAgreement) {
    const { client: rpc, escrow } = this.chain;
    if (new Set([client, input.payee, input.arbiter]).size !== 3) {
      throw new ApiError(
        400,
        'invalid_request',
        'Client, payee and arbiter must be three different addresses.',
      );
    }
    const now = await this.chain.now();
    const milestones = input.milestones.map((m) => ({
      title: m.title,
      amount: m.amount.toString(),
      startBy: Math.floor(Date.parse(m.startBy) / 1000),
    }));
    if (milestones.some((m) => m.startBy <= now)) {
      throw new ApiError(400, 'invalid_request', 'Every start deadline must be in the future.');
    }

    const id = randomUUID();
    const terms: Terms = {
      version: 1,
      id,
      chainId: rpc.chain!.id,
      escrow: escrow.address,
      title: input.title,
      description: input.description,
      client,
      payee: input.payee,
      arbiter: input.arbiter,
      reviewWindow: input.reviewDays * 86_400,
      feeBps: await rpc.readContract({ ...escrow, functionName: 'protocolFeeBps' }),
      milestones,
    };
    const text = JSON.stringify(terms);
    await this.db.transaction(async (tx) => {
      await tx.query(
        `insert into agreements (id, client, payee, arbiter, terms, terms_hash) values ($1, $2, $3, $4, $5, $6)`,
        [id, client, input.payee, input.arbiter, text, keccak256(stringToBytes(text))],
      );
      for (const [index, m] of milestones.entries()) {
        await tx.query(
          'insert into milestones (agreement_id, index, title, amount, start_by) values ($1, $2, $3, $4, $5)',
          [id, index, m.title, m.amount, m.startBy],
        );
      }
    });
    return this.view(client, id);
  }

  async list(wallet: Address) {
    const { rows } = await this.db.query<Row>(
      `select id, status, client, payee, arbiter, terms::json ->> 'title' as title,
         (select sum(amount) from milestones where agreement_id = id)::text as total
       from agreements where $1 in (client, payee, arbiter) order by created_at desc limit 100`,
      [wallet],
    );
    return rows;
  }

  async view(wallet: Address, id: string) {
    const row = await this.find(wallet, id);
    const terms = JSON.parse(row.terms) as Terms;
    const { rows: milestones } = await this.db.query<MilestoneRow>(
      'select * from milestones where agreement_id = $1 order by index',
      [id],
    );
    const { rows: events } = await this.db.query<{
      name: string;
      args: Record<string, string>;
      tx_hash: Hex;
      block_time: string | number;
    }>(
      `select name, args, tx_hash, block_time from chain_events
       where agreement_id = $1 order by block_number desc, log_index desc`,
      [id],
    );
    const offer = await this.offer(id);
    return {
      id,
      status: row.status,
      onchainId: row.onchain_id,
      title: terms.title,
      description: terms.description,
      client: row.client,
      payee: row.payee,
      arbiter: row.arbiter,
      reviewWindow: terms.reviewWindow,
      feeBps: terms.feeBps,
      terms: row.terms,
      termsHash: row.terms_hash,
      milestones: milestones.map((m) => ({
        index: m.index,
        title: m.title,
        amount: m.amount,
        startBy: Number(m.start_by),
        state: m.state,
        actBy: m.act_by === null ? null : Number(m.act_by),
        payeeAmount: m.payee_amount,
        clientAmount: m.client_amount,
      })),
      cancelOffer: offer && {
        signer: offer.signer,
        payeeAmount: offer.payee_amount,
        clientAmount: offer.client_amount,
        deadline: Number(offer.deadline),
      },
      activity: events.map((e) => ({
        event: e.name,
        milestone: e.args['index'] === undefined ? null : Number(e.args['index']),
        by: e.args['by'] ?? null,
        txHash: e.tx_hash,
        at: Number(e.block_time),
      })),
    };
  }

  /** EIP-2612 permit for exactly the total, so no allowance is left behind. */
  async permit(wallet: Address, id: string) {
    const { total, row } = await this.fundable(wallet, id);
    const token = await this.chain.token();
    const [name, version, nonce, now] = await Promise.all([
      this.chain.client.readContract({ ...token, functionName: 'name' }),
      this.chain.client.readContract({ ...token, functionName: 'version' }),
      this.chain.client.readContract({ ...token, functionName: 'nonces', args: [row.client] }),
      this.chain.now(),
    ]);
    return permitTypedData(
      { name, version, chainId: this.chain.client.chain!.id, verifyingContract: token.address },
      {
        owner: row.client,
        spender: this.chain.escrow.address,
        value: total,
        nonce,
        deadline: now + PERMIT_LIFETIME,
      },
    );
  }

  async transaction(wallet: Address, id: string, action: Action): Promise<PreparedTransaction> {
    const { escrow } = this.chain;
    if (action.action === 'approve') {
      const { total } = await this.fundable(wallet, id);
      return this.chain.prepare(wallet, await this.chain.token(), 'approve', [escrow.address, total]);
    }
    if (action.action === 'create') {
      const { args } = await this.fundable(wallet, id);
      if (!action.permit) return this.chain.prepare(wallet, escrow, 'createAgreement', [args]);
      const { r, s, yParity } = parseSignature(action.permit.signature as Hex);
      const permit = { deadline: BigInt(action.permit.deadline), v: yParity + 27, r, s };
      return this.chain.prepare(wallet, escrow, 'createAgreementWithPermit', [args, permit]);
    }

    const { onchain_id: onchainId } = await this.find(wallet, id);
    if (!onchainId) throw new ApiError(409, 'not_funded', 'This agreement has no confirmed funding yet.');
    const agreement = BigInt(onchainId);
    switch (action.action) {
      case 'cancel': {
        const offer = await this.offer(id);
        if (!offer)
          throw new ApiError(409, 'no_cancel_offer', 'The other side has not signed a cancellation.');
        const args = [agreement, BigInt(offer.payee_amount), BigInt(offer.deadline), offer.signature];
        return this.chain.prepare(wallet, escrow, 'cancelAgreement', args);
      }
      case 'revokeCancel':
        return this.chain.prepare(wallet, escrow, 'revokeCancelSignature', [agreement]);
      case 'resolve':
        return this.chain.prepare(wallet, escrow, 'resolveDispute', [
          agreement,
          BigInt(action.milestone),
          action.payeeAmount,
        ]);
      default: {
        const functionName = {
          start: 'startMilestone',
          deliver: 'deliverMilestone',
          release: 'releaseMilestone',
          claim: 'claimMilestone',
          refund: 'refundMilestone',
          dispute: 'openDispute',
          settle: 'settleStaleDispute',
        }[action.action];
        return this.chain.prepare(wallet, escrow, functionName, [agreement, BigInt(action.milestone)]);
      }
    }
  }

  async cancelTypedData(wallet: Address, id: string, payeeAmount: bigint, deadline?: number) {
    const { row, agreement } = await this.onchain(wallet, id);
    if (wallet === row.arbiter)
      throw new ApiError(403, 'not_a_party', 'Only the client and payee can cancel.');
    if (payeeAmount > agreement.openAmount) {
      throw new ApiError(400, 'invalid_request', 'The payee share is more than what is still open.');
    }
    return cancelTypedData(this.chain.client.chain!.id, this.chain.escrow.address, {
      agreementId: BigInt(row.onchain_id!),
      payeeAmount,
      clientAmount: agreement.openAmount - payeeAmount,
      nonce: BigInt(agreement.nonce),
      deadline: deadline ?? (await this.chain.now()) + CANCEL_OFFER_LIFETIME,
    });
  }

  async saveCancelOffer(wallet: Address, id: string, payeeAmount: bigint, deadline: number, signature: Hex) {
    const typedData = await this.cancelTypedData(wallet, id, payeeAmount, deadline);
    if (!(await this.chain.client.verifyTypedData({ ...typedData, address: wallet, signature }))) {
      throw new ApiError(400, 'invalid_signature', 'The signature does not match this cancellation.');
    }
    await this.db.query(
      `insert into cancel_offers values ($1, $2, $3, $4, $5, $6)
       on conflict (agreement_id) do update set signer = excluded.signer, payee_amount = excluded.payee_amount,
         client_amount = excluded.client_amount, deadline = excluded.deadline, signature = excluded.signature`,
      [id, wallet, payeeAmount, typedData.message.clientAmount, deadline, signature],
    );
    return this.view(wallet, id);
  }

  async balance(wallet: Address) {
    const token = await this.chain.token();
    const [credit, balance, now] = await Promise.all([
      this.chain.client.readContract({ ...this.chain.escrow, functionName: 'credits', args: [wallet] }),
      this.chain.client.readContract({ ...token, functionName: 'balanceOf', args: [wallet] }),
      this.chain.now(),
    ]);
    return { withdrawable: credit.toString(), wallet: balance.toString(), chainTime: now };
  }

  withdrawal(wallet: Address): Promise<PreparedTransaction> {
    return this.chain.prepare(wallet, this.chain.escrow, 'withdraw', []);
  }

  /** People who aren't part of an agreement get the same 404 as for one that doesn't exist. */
  private async find(wallet: Address, id: string): Promise<AgreementRow> {
    const { rows } = await this.db.query<AgreementRow>(
      'select * from agreements where id = $1 and $2 in (client, payee, arbiter)',
      [id, wallet],
    );
    if (!rows[0]) throw new ApiError(404, 'not_found', 'No such agreement.');
    return rows[0];
  }

  private async offer(id: string): Promise<OfferRow | null> {
    const { rows } = await this.db.query<OfferRow>('select * from cancel_offers where agreement_id = $1', [
      id,
    ]);
    return rows[0] ?? null;
  }

  private async onchain(wallet: Address, id: string) {
    const row = await this.find(wallet, id);
    if (row.status !== 'active') throw new ApiError(409, 'not_active', 'This agreement is not active.');
    const agreement = await this.chain.client.readContract({
      ...this.chain.escrow,
      functionName: 'getAgreement',
      args: [BigInt(row.onchain_id!)],
    });
    return { row, agreement };
  }

  private async fundable(wallet: Address, id: string) {
    const row = await this.find(wallet, id);
    if (row.client !== wallet)
      throw new ApiError(403, 'not_the_client', 'Only the client funds an agreement.');
    if (row.status !== 'draft')
      throw new ApiError(409, 'already_funded', 'This agreement is already funded.');
    const terms = JSON.parse(row.terms) as Terms;
    const milestones = terms.milestones.map((m) => ({ amount: BigInt(m.amount), startBy: m.startBy }));
    return {
      row,
      total: milestones.reduce((sum, m) => sum + m.amount, 0n),
      args: {
        payee: row.payee,
        arbiter: row.arbiter,
        termsHash: row.terms_hash,
        reviewWindow: terms.reviewWindow,
        maxFeeBps: terms.feeBps,
        milestones,
      },
    };
  }
}
