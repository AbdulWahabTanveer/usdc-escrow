import { Logger } from '@nestjs/common';
import { escrowAbi } from '@usdc-escrow/contracts/abi';
import type { ContractEventName, GetContractEventsReturnType } from 'viem';
import type { Terms } from '../agreements/agreements.service.js';
import type { Row, Sql } from '../db.js';
import { queueWebhooks } from '../webhooks/outbox.js';

type EscrowEvent = GetContractEventsReturnType<
  typeof escrowAbi,
  ContractEventName<typeof escrowAbi>,
  true
>[number];
type EventOf<Name extends EscrowEvent['eventName']> = Extract<EscrowEvent, { eventName: Name }>;

const logger = new Logger('Watcher');

/**
 * One confirmed event: record it, move the agreement on, queue the webhooks. All in the caller's
 * transaction, so either everything below happened or nothing did. Seeing the event again does nothing.
 */
export async function applyEvent(tx: Sql, event: EscrowEvent, blockTime: bigint): Promise<void> {
  if (!('agreementId' in event.args)) return; // fees, withdrawals and ownership

  const agreementId =
    event.eventName === 'AgreementCreated'
      ? await findDraft(tx, event)
      : await one<{ id: string }>(tx, 'select id from agreements where onchain_id = $1', [
          event.args.agreementId,
        ]);
  const { rows } = await tx.query(
    `insert into chain_events values ($1, $2, $3, $4, $5, $6, $7) on conflict do nothing returning tx_hash`,
    [
      event.transactionHash,
      event.logIndex,
      event.blockNumber,
      blockTime,
      agreementId?.id ?? null,
      event.eventName,
      stringify(event.args),
    ],
  );
  if (rows.length === 0 || !agreementId) return;
  const id = agreementId.id;

  // Every change on chain bumps the agreement's nonce, which voids a signed cancellation.
  await tx.query('delete from cancel_offers where agreement_id = $1', [id]);

  const type = await project(tx, id, event);
  if (!type) return;
  await tx.query(
    `update agreements set status = 'completed' where id = $1 and status = 'active' and not exists
       (select 1 from milestones where agreement_id = $1 and state in ('funded', 'started', 'delivered', 'disputed'))`,
    [id],
  );
  await queueWebhooks(tx, id, type, {
    ...(JSON.parse(stringify(event.args)) as Row),
    agreementId: id,
    onchainId: event.args.agreementId.toString(),
    transactionHash: event.transactionHash,
    blockNumber: Number(event.blockNumber),
    logIndex: event.logIndex,
  });
}

/** Updates our copy and returns the webhook type, if the event has one. */
async function project(tx: Sql, id: string, event: EscrowEvent): Promise<string | null> {
  const milestone = (index: bigint, state: string, more: Row = {}) => {
    const values = { act_by: null, payee_amount: null, client_amount: null, ...more };
    return tx.query(
      `update milestones set state = $3, act_by = $4, payee_amount = $5, client_amount = $6
       where agreement_id = $1 and index = $2`,
      [id, Number(index), state, values.act_by, values.payee_amount, values.client_amount],
    );
  };

  switch (event.eventName) {
    case 'AgreementCreated':
      await tx.query(`update agreements set status = 'active', onchain_id = $2 where id = $1`, [
        id,
        event.args.agreementId,
      ]);
      await tx.query(`update milestones set state = 'funded' where agreement_id = $1`, [id]);
      return 'agreement.funded';
    case 'MilestoneStarted':
      await milestone(event.args.index, 'started');
      return 'milestone.started';
    case 'MilestoneDelivered':
      await milestone(event.args.index, 'delivered', { act_by: event.args.reviewEndsAt });
      return 'milestone.delivered';
    case 'MilestoneReleased':
      await milestone(event.args.index, 'released', {
        payee_amount: event.args.payeeAmount,
        client_amount: 0n,
      });
      return 'milestone.released';
    case 'MilestoneRefunded':
      await milestone(event.args.index, 'refunded', {
        payee_amount: 0n,
        client_amount: event.args.clientAmount,
      });
      return 'milestone.refunded';
    case 'DisputeOpened':
      await milestone(event.args.index, 'disputed', { act_by: event.args.arbiterDeadline });
      return 'milestone.disputed';
    case 'DisputeResolved':
      await milestone(event.args.index, 'resolved', {
        payee_amount: event.args.payeeAmount,
        client_amount: event.args.clientAmount,
      });
      return 'milestone.resolved';
    case 'AgreementCancelled':
      await tx.query(`update agreements set status = 'cancelled' where id = $1`, [id]);
      await tx.query(
        `update milestones set state = 'cancelled', act_by = null
         where agreement_id = $1 and state in ('funded', 'started', 'delivered', 'disputed')`,
        [id],
      );
      return 'agreement.cancelled';
    default:
      return null;
  }
}

/**
 * The terms hash is public and anyone can create an agreement on chain, so a matching hash is not
 * enough. The parties and the money have to match what was drafted too.
 */
async function findDraft(tx: Sql, event: EventOf<'AgreementCreated'>): Promise<{ id: string } | undefined> {
  const { client, payee, arbiter, termsHash, reviewWindow, milestones, agreementId } = event.args;
  const draft = await one<{ id: string; terms: string }>(
    tx,
    'select id, terms from agreements where client = $1 and terms_hash = $2',
    [client, termsHash],
  );
  const terms = draft && (JSON.parse(draft.terms) as Terms);
  const matches =
    terms?.payee === payee &&
    terms.arbiter === arbiter &&
    terms.reviewWindow === reviewWindow &&
    terms.milestones.length === milestones.length &&
    terms.milestones.every(
      (m, i) => m.amount === `${milestones[i]!.amount}` && m.startBy === milestones[i]!.startBy,
    );
  if (!matches) logger.warn(`Agreement ${agreementId} on chain matches no draft`);
  return matches ? draft : undefined;
}

async function one<T>(tx: Sql, text: string, params: unknown[]): Promise<T | undefined> {
  return (await tx.query<T>(text, params)).rows[0];
}

const stringify = (value: unknown) =>
  JSON.stringify(value, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
