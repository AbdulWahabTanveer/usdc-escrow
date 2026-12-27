import { isAddress, type Address } from 'viem';
import { z } from 'zod';

const flag = z.enum(['true', 'false']).transform((v) => v === 'true');

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().default(4200),
    /** postgres://..., or pglite: followed by a folder. Plain "pglite:" keeps it in memory. */
    DATABASE_URL: z.string().default('pglite:'),
    /** Where the page is served. Also the domain a wallet has to sign in to. */
    WEB_ORIGIN: z.url().default('http://localhost:3200'),
    /** Proxy hops to trust for the client IP. Wrong here means rate limits hit the proxy, or nobody. */
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),
    RPC_URL: z.url().default('http://127.0.0.1:8547'),
    CHAIN_ID: z.coerce.number().default(31337),
    ESCROW_ADDRESS: z.custom<Address>((v) => typeof v === 'string' && isAddress(v), 'not an address'),
    ESCROW_DEPLOY_BLOCK: z.coerce.number().int().min(0).default(0),
    CONFIRMATIONS: z.coerce.number().int().min(1).default(12),
    POLL_INTERVAL_MS: z.coerce.number().default(4000),
    /** Turned off in tests, which step the watcher and the webhooks themselves. */
    BACKGROUND_JOBS: flag.default(true),
    WEBHOOK_SIGNING_KEY: z.string().min(32),
    WEBHOOK_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(7),
    WEBHOOK_BACKOFF_SECONDS: z.coerce.number().min(0).default(30),
    WEBHOOK_ALLOW_PRIVATE_TARGETS: flag.default(false),
  })
  .refine((c) => c.NODE_ENV !== 'production' || !c.WEBHOOK_ALLOW_PRIVATE_TARGETS, {
    message: 'WEBHOOK_ALLOW_PRIVATE_TARGETS is for local use only',
  })
  .refine((c) => c.NODE_ENV !== 'production' || c.WEB_ORIGIN.startsWith('https://'), {
    message: 'WEB_ORIGIN must be https in production',
  });

export type Config = z.output<typeof schema>;
export const CONFIG = Symbol('config');

export function loadConfig(env: Record<string, string | undefined>): Config {
  const result = schema.safeParse(env);
  if (!result.success) throw new Error(`Invalid configuration\n${z.prettifyError(result.error)}`);
  return result.data;
}
