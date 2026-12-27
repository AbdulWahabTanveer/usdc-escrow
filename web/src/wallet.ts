import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { getAddress, type Address, type Hex, type TypedDataDefinition } from 'viem';
import { hardhat, sepolia } from 'viem/chains';
import { createSiweMessage } from 'viem/siwe';
import { createConfig, http, useConfig, type Connector } from 'wagmi';
import {
  connect,
  disconnect,
  getConnection,
  sendTransaction,
  signMessage,
  signTypedData,
  waitForTransactionReceipt,
} from 'wagmi/actions';
import { api, type PreparedTransaction } from './api';
import { announceLocalWallets } from './local-wallets';

const chain = import.meta.env.VITE_CHAIN_ID === '11155111' ? sepolia : hardhat;
export const escrow = getAddress(import.meta.env.VITE_ESCROW_ADDRESS);

// Before createConfig: wagmi drops wallets that announce themselves while it restores its own state.
if (import.meta.env.VITE_LOCAL_WALLETS) {
  announceLocalWallets(JSON.parse(import.meta.env.VITE_LOCAL_WALLETS) as Record<string, Address>, '/rpc');
}

// Injected wallets come from EIP-6963 discovery, which wagmi does by default.
export const wagmiConfig = createConfig({
  chains: [chain],
  transports: { [sepolia.id]: http(import.meta.env.VITE_RPC_URL), [hardhat.id]: http('/rpc') },
});

export function useSession() {
  const config = useConfig();
  const queries = useQueryClient();

  /** Forgets everything the previous user could see. */
  const setUser = useCallback(
    (user: { address: Address } | null) => {
      queries.removeQueries({ predicate: (query) => query.queryKey[0] !== 'me' });
      queries.setQueryData(['me'], user);
    },
    [queries],
  );

  const signIn = useCallback(
    async (connector: Connector) => {
      if (getConnection(config).connector?.uid !== connector.uid) {
        await connect(config, { connector, chainId: chain.id });
      }
      const address = getConnection(config).address!;
      const { nonce } = await api<{ nonce: string }>('POST', '/auth/nonce');
      const message = createSiweMessage({
        address,
        nonce,
        domain: location.host,
        uri: location.origin,
        chainId: chain.id,
        version: '1',
        statement: 'Sign in to Milestone escrow. This does not move any money.',
        issuedAt: new Date(),
        expirationTime: new Date(Date.now() + 5 * 60_000),
      });
      const signature = await signMessage(config, { message });
      await api('POST', '/auth/sign-in', { message, signature });
      setUser({ address });
    },
    [config, setUser],
  );

  const signOut = useCallback(async () => {
    await api('POST', '/auth/sign-out');
    await disconnect(config);
    setUser(null);
  }, [config, setUser]);

  return { signIn, signOut };
}

/** Runs one wallet action at a time and keeps what to tell the user about it. */
export function useWalletAction() {
  const config = useConfig();
  const queries = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(
    async (label: string, work: (wallet: WalletTools) => Promise<unknown>) => {
      setBusy(label);
      setError(null);
      try {
        await work({
          sign(typedData, expected) {
            const message = typedData.message;
            for (const [field, value] of Object.entries(expected)) {
              if (String(message[field]) !== String(value))
                throw new Error('The API asked for a different signature.');
            }
            return signTypedData(config, typedData);
          },
          async send(transaction) {
            if (getAddress(transaction.to) !== escrow)
              throw new Error('The API returned an unexpected contract.');
            const hash = await sendTransaction(config, { to: escrow, data: transaction.data });
            const { status } = await waitForTransactionReceipt(config, { hash });
            if (status !== 'success') throw new Error('The transaction failed on chain. Nothing changed.');
            return hash;
          },
        });
        await queries.invalidateQueries();
      } catch (e) {
        setError(readable(e));
      } finally {
        setBusy(null);
      }
    },
    [config, queries],
  );
  return { run, busy, error };
}

/**
 * The API prepares what gets signed, and an API can be compromised. The page only lets through
 * signatures with the values it expects, and calls to the escrow it was built for.
 */
export interface WalletTools {
  sign: (typedData: TypedDataDefinition, expected: Record<string, string | bigint>) => Promise<Hex>;
  send: (transaction: PreparedTransaction) => Promise<Hex>;
}

export function readable(error: unknown): string {
  if (error && typeof error === 'object' && 'shortMessage' in error) return String(error.shortMessage);
  return error instanceof Error ? error.message : 'Something went wrong.';
}
