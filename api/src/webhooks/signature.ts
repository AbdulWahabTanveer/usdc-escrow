import { createHmac } from 'node:crypto';

/**
 * Each endpoint's secret is derived from one server key, so there is nothing secret in the database.
 * The cost: a leaked secret is replaced by replacing the endpoint.
 */
export function endpointSecret(signingKey: string, endpointId: string): string {
  return `whsec_${createHmac('sha256', signingKey).update(endpointId).digest('base64')}`;
}

/** Headers of the Standard Webhooks spec: https://www.standardwebhooks.com */
export function signedHeaders(
  secret: string,
  id: string,
  body: string,
  now = new Date(),
): Record<string, string> {
  const timestamp = Math.floor(now.getTime() / 1000).toString();
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
  return {
    'webhook-id': id,
    'webhook-timestamp': timestamp,
    'webhook-signature': `v1,${signature}`,
  };
}
