import { randomUUID } from 'node:crypto';
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Address } from 'viem';
import { z } from 'zod';
import { Wallet } from '../auth/session.guard.js';
import { CONFIG, type Config } from '../config.js';
import { Db } from '../db.js';
import { ApiError } from '../errors.js';
import { uuid } from '../schemas.js';
import { urlProblem } from './safe-request.js';
import { endpointSecret } from './signature.js';

const MAX_ENDPOINTS = 5;
const endpointBody = z.object({ url: z.url({ protocol: /^https?$/ }).max(500) });

@ApiTags('webhooks')
@Controller('v1/webhooks')
export class WebhooksController {
  constructor(
    private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  @Post('endpoints')
  @ApiOperation({ summary: 'Receive events for agreements where the wallet is client or payee' })
  async add(@Wallet() wallet: Address, @Body({ schema: endpointBody }) body: z.output<typeof endpointBody>) {
    const problem = this.config.WEBHOOK_ALLOW_PRIVATE_TARGETS ? null : urlProblem(body.url);
    if (problem) throw new ApiError(400, 'invalid_webhook_url', `The URL ${problem}.`);
    const id = randomUUID();
    const { rows } = await this.db.query(
      `insert into webhook_endpoints (id, owner, url)
       select $1, $2, $3 where (select count(*) from webhook_endpoints where owner = $2) < $4 returning id`,
      [id, wallet, body.url, MAX_ENDPOINTS],
    );
    if (rows.length === 0) {
      throw new ApiError(409, 'too_many_endpoints', `A wallet can have ${MAX_ENDPOINTS} endpoints.`);
    }
    return { id, url: body.url, secret: endpointSecret(this.config.WEBHOOK_SIGNING_KEY, id) };
  }

  @Get('endpoints')
  async list(@Wallet() wallet: Address) {
    const { rows } = await this.db.query(
      'select id, url from webhook_endpoints where owner = $1 order by created_at',
      [wallet],
    );
    return rows;
  }

  @Delete('endpoints/:id')
  @HttpCode(204)
  async remove(@Wallet() wallet: Address, @Param('id', { schema: uuid }) id: string): Promise<void> {
    await this.db.query('delete from webhook_endpoints where id = $1 and owner = $2', [id, wallet]);
  }

  @Get('deliveries')
  @ApiOperation({ summary: 'The last 100 deliveries. The ones with status "dead" need a replay.' })
  async deliveries(@Wallet() wallet: Address) {
    const { rows } = await this.db.query(
      `select d.id, d.event_id as "eventId", v.type, e.url, d.status, d.attempts, d.last_error as "lastError"
       from webhook_deliveries d join webhook_endpoints e on e.id = d.endpoint_id
       join webhook_events v on v.id = d.event_id
       where e.owner = $1 order by d.created_at desc limit 100`,
      [wallet],
    );
    return rows;
  }

  @Post('deliveries/:id/replay')
  @HttpCode(202)
  @ApiOperation({ summary: 'Send a finished delivery again, with the same webhook-id' })
  async replay(@Wallet() wallet: Address, @Param('id', { schema: uuid }) id: string): Promise<void> {
    const { rows } = await this.db.query(
      `update webhook_deliveries d set status = 'pending', attempts = 0, next_attempt_at = now()
       from webhook_endpoints e where e.id = d.endpoint_id and d.id = $1 and e.owner = $2 and d.status <> 'pending'
       returning d.id`,
      [id, wallet],
    );
    if (rows.length === 0) throw new ApiError(404, 'not_found', 'No finished delivery with this ID.');
  }
}
