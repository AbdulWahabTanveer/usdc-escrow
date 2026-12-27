import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { Address } from 'viem';
import { useConnection, useConnectors, type Connector } from 'wagmi';
import { AgreementView } from './AgreementView';
import { api, roleOf, sameAddress, type Balance, type Summary } from './api';
import { short, usdc } from './format';
import { NewAgreement } from './NewAgreement';
import { readable, useSession, useWalletAction } from './wallet';

export function App() {
  const connection = useConnection();
  const me = useQuery({
    queryKey: ['me'],
    queryFn: () => api<{ address: Address }>('GET', '/auth/me').catch(() => null),
    staleTime: Infinity,
  });
  if (me.isPending || connection.isReconnecting) return null;
  // The session belongs to one address. If the wallet moves to another, sign in again.
  const signedIn = me.data && connection.address && sameAddress(me.data.address, connection.address);
  return signedIn ? <Workspace address={me.data!.address} /> : <SignIn />;
}

function SignIn() {
  const connectors = useConnectors();
  const { signIn } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = (connector: Connector) => {
    setBusy(true);
    setError(null);
    signIn(connector)
      .catch((e: unknown) => setError(readable(e)))
      .finally(() => setBusy(false));
  };

  return (
    <main className="signin">
      <Wordmark />
      <h1>The money is there before the work starts.</h1>
      <p className="lead">
        A client puts USDC for each milestone into a contract. It goes to the payee when the client accepts
        the work, or when they say nothing for the agreed number of days.
      </p>
      <h2 id="wallets">Sign in with a wallet</h2>
      <ul className="wallets" aria-labelledby="wallets">
        {connectors.map((connector) => (
          <li key={connector.uid}>
            <button disabled={busy} onClick={() => start(connector)}>
              {connector.name}
            </button>
          </li>
        ))}
      </ul>
      {connectors.length === 0 && <p>No wallet found in this browser. Install one, then reload the page.</p>}
      <p className="error" role="alert">
        {error}
      </p>
      <p className="quiet">Demo project on test money. The contract has not been audited.</p>
    </main>
  );
}

function Workspace({ address }: { address: Address }) {
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const { signOut } = useSession();
  const list = useQuery({
    queryKey: ['agreements'],
    queryFn: () => api<Summary[]>('GET', '/agreements'),
    refetchInterval: 4000,
  });
  const balance = useQuery({
    queryKey: ['balance'],
    queryFn: () => api<Balance>('GET', '/balance'),
    refetchInterval: 4000,
  });
  const { run, busy, error } = useWalletAction();
  const current = selected ?? list.data?.[0]?.id;

  return (
    <div className="workspace">
      <header>
        <Wordmark />
        {balance.data && balance.data.withdrawable !== '0' && (
          <button
            className="primary"
            disabled={!!busy}
            onClick={() => void run('withdraw', async ({ send }) => send(await api('POST', '/withdrawals')))}
          >
            Withdraw {usdc(balance.data.withdrawable)}
          </button>
        )}
        <div className="account">
          <span title={address}>{short(address)}</span>
          {balance.data && <span className="quiet">{usdc(balance.data.wallet)} USDC</span>}
        </div>
        <button className="plain" onClick={() => void signOut()}>
          Sign out
        </button>
      </header>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      <nav aria-label="Agreements">
        <button className="new" aria-pressed={creating} onClick={() => setCreating(true)}>
          New agreement
        </button>
        <ul>
          {list.data?.map((item) => (
            <li key={item.id}>
              <button
                aria-current={!creating && item.id === current ? 'true' : undefined}
                onClick={() => {
                  setSelected(item.id);
                  setCreating(false);
                }}
              >
                <strong>{item.title}</strong>
                <span>{usdc(item.total)}</span>
                <span className="quiet">
                  {item.status === 'draft' ? 'Not funded' : item.status}, you are the {roleOf(item, address)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </nav>

      <main>
        {creating ? (
          <NewAgreement
            onDone={(id) => {
              setSelected(id);
              setCreating(false);
            }}
            onCancel={() => setCreating(false)}
          />
        ) : current ? (
          <AgreementView
            key={current}
            id={current}
            address={address}
            chainTime={balance.data?.chainTime ?? 0}
          />
        ) : (
          list.isSuccess && (
            <p className="empty">No agreements yet. Start one, or ask a client to name you as payee.</p>
          )
        )}
      </main>
    </div>
  );
}

function Wordmark() {
  return (
    <p className="wordmark">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <rect width="7" height="16" fill="var(--paid)" />
        <rect x="8" width="4" height="16" fill="var(--review)" />
        <rect x="13" width="3" height="16" fill="var(--open)" />
      </svg>
      Milestone escrow
    </p>
  );
}
