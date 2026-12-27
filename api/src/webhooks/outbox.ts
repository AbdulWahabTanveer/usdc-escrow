import { randomUUID } from 'node:crypto';
import type { Row, Sql } from '../db.js';

/** Written in the same transaction as the state change, so neither can exist without the other. */
export async function queueWebhooks(tx: Sql, agreementId: string, type: string, data: Row): Promise<void> {
  const { rows: endpoints } = await tx.query<{ id: string }>(
    `select e.id from webhook_endpoints e join agreements a on e.owner in (a.client, a.payee) where a.id = $1`,
    [agreementId],
  );
  if (endpoints.length === 0) return;
  const eventId = randomUUID();
  const body = JSON.stringify({ id: eventId, type, createdAt: new Date().toISOString(), data });
  await tx.query('insert into webhook_events values ($1, $2, $3)', [eventId, type, body]);
  for (const endpoint of endpoints) {
    await tx.query('insert into webhook_deliveries (id, event_id, endpoint_id) values ($1, $2, $3)', [
      randomUUID(),
      eventId,
      endpoint.id,
    ]);
  }
}
