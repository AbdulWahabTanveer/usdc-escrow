import type { Address, Hex } from 'viem';

export type State =
  | 'planned'
  | 'funded'
  | 'started'
  | 'delivered'
  | 'disputed'
  | 'released'
  | 'refunded'
  | 'resolved'
  | 'cancelled';

export interface Milestone {
  index: number;
  title: string;
  amount: string;
  startBy: number;
  state: State;
  actBy: number | null;
  payeeAmount: string | null;
  clientAmount: string | null;
}

export interface Summary {
  id: string;
  status: 'draft' | 'active' | 'completed' | 'cancelled';
  title: string;
  client: Address;
  payee: Address;
  arbiter: Address;
  total: string;
}

export interface Agreement extends Omit<Summary, 'total'> {
  description: string;
  reviewWindow: number;
  feeBps: number;
  terms: string;
  termsHash: Hex;
  milestones: Milestone[];
  cancelOffer: { signer: Address; payeeAmount: string; clientAmount: string; deadline: number } | null;
  activity: { event: string; milestone: number | null; by: Address | null; txHash: Hex; at: number }[];
}

export interface Balance {
  withdrawable: string;
  wallet: string;
  chainTime: number;
}

export interface PreparedTransaction {
  to: Address;
  data: Hex;
}

export type Role = 'client' | 'payee' | 'arbiter';

export function roleOf(agreement: Pick<Summary, 'client' | 'payee'>, address: Address): Role {
  if (sameAddress(agreement.client, address)) return 'client';
  return sameAddress(agreement.payee, address) ? 'payee' : 'arbiter';
}

export const sameAddress = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/v1${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  if (!response.ok) {
    const problem = parse(text) as { detail?: string } | undefined;
    throw new Error(problem?.detail ?? `The API answered ${response.status}.`);
  }
  return (text ? JSON.parse(text) : undefined) as T;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
