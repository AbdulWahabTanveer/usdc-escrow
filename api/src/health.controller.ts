import { Controller, Get, Inject } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from './auth/session.guard.js';
import { CONFIG, type Config } from './config.js';
import { Db } from './db.js';
import { ApiError } from './errors.js';
import { Watcher } from './watcher/watcher.js';

const MAX_BLOCKS_BEHIND = 50;

@ApiTags('health')
@Public()
@SkipThrottle()
@Controller('health')
export class HealthController {
  constructor(
    private readonly db: Db,
    private readonly watcher: Watcher,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  @Get('live')
  live() {
    return { status: 'ok' };
  }

  /** Down when the database or the RPC is, or when the watcher is stuck or far behind. */
  @Get('ready')
  async ready() {
    try {
      await this.db.query('select 1');
      const position = await this.watcher.position();
      const behind = position.head - position.processed;
      if (this.watcher.problem) throw new Error(this.watcher.problem);
      if (behind > this.config.CONFIRMATIONS + MAX_BLOCKS_BEHIND)
        throw new Error(`watcher is ${behind} blocks behind`);
      return { status: 'ok', ...position };
    } catch (error) {
      throw new ApiError(503, 'not_ready', error instanceof Error ? error.message : 'unknown');
    }
  }
}
