import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Hex } from 'viem';
import { Chain } from '../chain.js';
import { CONFIG, type Config } from '../config.js';
import { Db } from '../db.js';
import { applyEvent } from './apply-event.js';

const MAX_BLOCKS_PER_TICK = 2000n;

/**
 * Reads only blocks that already have enough confirmations, so an ordinary reorg never reaches the
 * database. For anything harder (deep reorgs, backfills, several contracts) see
 * https://github.com/AbdulWahabTanveer/chain-event-indexer
 */
@Injectable()
export class Watcher {
  private readonly logger = new Logger('Watcher');
  /** Set when the last tick failed. Reported by the readiness check. */
  problem: string | null = null;

  constructor(
    private readonly db: Db,
    private readonly chain: Chain,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async tick(): Promise<void> {
    try {
      await this.advance();
      this.problem = null;
    } catch (error) {
      this.problem = error instanceof Error ? error.message : String(error);
      this.logger.error(this.problem);
    }
  }

  async position(): Promise<{ processed: number; head: number }> {
    const [cursor, head] = await Promise.all([this.cursor(), this.chain.client.getBlockNumber()]);
    return { processed: Number(cursor?.number ?? 0), head: Number(head) };
  }

  private async advance(): Promise<void> {
    const { client, escrow } = this.chain;
    const cursor = await this.cursor();
    const from = cursor ? cursor.number + 1n : BigInt(this.config.ESCROW_DEPLOY_BLOCK);
    // A transaction in the newest block has one confirmation.
    const confirmed = (await client.getBlockNumber()) - BigInt(this.config.CONFIRMATIONS) + 1n;
    const to = confirmed < from + MAX_BLOCKS_PER_TICK ? confirmed : from + MAX_BLOCKS_PER_TICK;
    if (to < from) return;

    const target = await client.getBlock({ blockNumber: to });
    if (cursor && (await client.getBlock({ blockNumber: cursor.number })).hash !== cursor.hash) {
      // Webhooks for the old blocks are already out, so rolling back is a decision for a person.
      throw new Error(
        `Reorg deeper than ${this.config.CONFIRMATIONS} confirmations at block ${cursor.number}`,
      );
    }
    const events = await client.getContractEvents({ ...escrow, fromBlock: from, toBlock: to, strict: true });
    const times = new Map<bigint, bigint>();
    for (const { blockNumber } of events) {
      if (!times.has(blockNumber)) times.set(blockNumber, (await client.getBlock({ blockNumber })).timestamp);
    }
    // Same hash before and after means every read above came from one chain.
    if ((await client.getBlock({ blockNumber: to })).hash !== target.hash) return;

    await this.db.transaction(async (tx) => {
      for (const event of events) await applyEvent(tx, event, times.get(event.blockNumber)!);
      await tx.query(
        `insert into watcher_cursor values (1, $1, $2)
         on conflict (id) do update set block_number = excluded.block_number, block_hash = excluded.block_hash`,
        [to, target.hash],
      );
    });
  }

  private async cursor(): Promise<{ number: bigint; hash: Hex } | undefined> {
    const { rows } = await this.db.query<{ block_number: string | number; block_hash: Hex }>(
      'select block_number, block_hash from watcher_cursor',
    );
    return rows[0] && { number: BigInt(rows[0].block_number), hash: rows[0].block_hash };
  }
}
