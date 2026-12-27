import { Inject, Injectable, Logger } from '@nestjs/common';
import { CONFIG, type Config } from '../config.js';
import { Db } from '../db.js';
import { post, publicOnlyLookup } from './safe-request.js';
import { endpointSecret, signedHeaders } from './signature.js';

interface Due {
  id: string;
  attempts: number;
  event_id: string;
  endpoint_id: string;
  url: string;
  body: string;
}

@Injectable()
export class Dispatcher {
  private readonly logger = new Logger('Webhooks');

  constructor(
    private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** Sends what is due. Delivery is at least once: a crash after sending means the merchant sees it twice. */
  async tick(): Promise<void> {
    // Claiming counts the attempt and hides the row for a minute. If this process dies while sending,
    // the row simply comes due again.
    const { rows } = await this.db.query<Due>(
      `with claimed as (
         update webhook_deliveries set attempts = attempts + 1, next_attempt_at = now() + interval '1 minute'
         where id in (
           select id from webhook_deliveries where status = 'pending' and next_attempt_at <= now()
           order by next_attempt_at limit 20 for update skip locked)
         returning *)
       select c.id, c.attempts, c.event_id, c.endpoint_id, e.url, v.body from claimed c
       join webhook_endpoints e on e.id = c.endpoint_id join webhook_events v on v.id = c.event_id`,
    );
    await Promise.all(rows.map((row) => this.deliver(row)));
  }

  private async deliver(due: Due): Promise<void> {
    const failure = await this.send(due);
    if (!failure) {
      await this.db.query(
        `update webhook_deliveries set status = 'delivered', last_error = null where id = $1`,
        [due.id],
      );
      return;
    }
    const dead = due.attempts >= this.config.WEBHOOK_MAX_ATTEMPTS;
    // 30 s, 2 min, 8 min, ... with up to 20% extra so a recovering merchant isn't hit all at once.
    const delay = this.config.WEBHOOK_BACKOFF_SECONDS * 4 ** (due.attempts - 1) * (1 + Math.random() / 5);
    await this.db.query(
      `update webhook_deliveries set status = $2, last_error = $3,
         next_attempt_at = now() + make_interval(secs => $4) where id = $1`,
      [due.id, dead ? 'dead' : 'pending', failure, delay],
    );
    if (dead) this.logger.warn(`Delivery ${due.id} gave up after ${due.attempts} attempts: ${failure}`);
  }

  private async send(due: Due): Promise<string | null> {
    const secret = endpointSecret(this.config.WEBHOOK_SIGNING_KEY, due.endpoint_id);
    const lookup = this.config.WEBHOOK_ALLOW_PRIVATE_TARGETS ? undefined : publicOnlyLookup();
    try {
      const status = await post(due.url, signedHeaders(secret, due.event_id, due.body), due.body, lookup);
      return status >= 200 && status < 300 ? null : `HTTP ${status}`;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
}
