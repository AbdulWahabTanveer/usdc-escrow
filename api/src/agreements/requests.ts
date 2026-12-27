import { z } from 'zod';
import { address, hex, usdc } from '../schemas.js';

const milestone = z.number().int().min(0).max(19);
const unixTime = z.number().int().positive();

export const newAgreement = z.object({
  title: z.string().trim().min(3).max(120),
  description: z.string().trim().max(4000).default(''),
  payee: address,
  arbiter: address,
  reviewDays: z.number().int().min(1).max(30),
  milestones: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(120),
        amount: usdc.refine((v) => v > 0n, 'must be more than zero'),
        startBy: z.iso.datetime({ offset: true }),
      }),
    )
    .min(1)
    .max(20),
});
export type NewAgreement = z.output<typeof newAgreement>;

export const action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('approve') }),
  z.object({
    action: z.literal('create'),
    permit: z.object({ deadline: unixTime, signature: hex }).optional(),
  }),
  z.object({
    action: z.enum(['start', 'deliver', 'release', 'claim', 'refund', 'dispute', 'settle']),
    milestone,
  }),
  z.object({ action: z.literal('resolve'), milestone, payeeAmount: usdc }),
  z.object({ action: z.enum(['cancel', 'revokeCancel']) }),
]);
export type Action = z.output<typeof action>;

export const cancelTerms = z.object({ payeeAmount: usdc });
export const cancelOffer = z.object({ payeeAmount: usdc, deadline: unixTime, signature: hex });
