import { getAddress, isAddress, parseUnits, zeroAddress } from 'viem';
import { z } from 'zod';

export const hex = z
  .string()
  .regex(/^0x([0-9a-fA-F]{2})+$/, 'must be 0x hex')
  .max(20_000);

/** Stored checksummed everywhere, so addresses can be compared as strings. */
export const address = z
  .string()
  .refine((v) => isAddress(v) && v !== zeroAddress, 'must be a valid address')
  .transform((v) => getAddress(v));

/** "1500" or "1500.25". Numbers are refused: a float has no business near money. */
export const usdc = z
  .string()
  .regex(/^\d{1,12}(\.\d{1,6})?$/, 'must be a USDC amount with up to 6 decimals')
  .transform((v) => parseUnits(v, 6));

export const uuid = z.uuid();
