import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { keccak256, parseUnits, stringToBytes, type Address, type Hex, type TypedDataDefinition } from 'viem';
import {
  api,
  roleOf,
  sameAddress,
  type Agreement,
  type Milestone,
  type PreparedTransaction,
  type Role,
} from './api';
import { date, dateTime, short, usdc } from './format';
import { escrow, useWalletAction } from './wallet';

/** What usually comes next, so those buttons stand out. */
const EXPECTED = ['funded start', 'started deliver', 'delivered release', 'delivered claim', 'funded refund'];
const OPEN = ['funded', 'started', 'delivered', 'disputed'];

export function AgreementView({
  id,
  address,
  chainTime,
}: {
  id: string;
  address: Address;
  chainTime: number;
}) {
  const { data: agreement } = useQuery({
    queryKey: ['agreement', id],
    queryFn: () => api<Agreement>('GET', `/agreements/${id}`),
    refetchInterval: 2000,
  });
  const { run, busy, error } = useWalletAction();
  // Sent and mined, but the API waits for more confirmations before it believes it.
  const [sent, setSent] = useState<Hex | null>(null);
  if (!agreement) return null;

  const role = roleOf(agreement, address);
  const waiting = sent !== null && !agreement.activity.some((a) => a.txHash === sent);
  const locked = busy !== null || waiting;

  const act = (action: string, more: object = {}) =>
    void run(action, async ({ send }) => {
      setSent(await send(await prepare(id, { action, ...more })));
    });

  const fund = () =>
    void run('fund', async ({ sign, send }) => {
      const permit = await api<TypedDataDefinition>('POST', `/agreements/${id}/permit`);
      const { deadline } = permit.message as { deadline: string };
      const signature = await sign(permit, { spender: escrow, value: total });
      setSent(
        await send(
          await prepare(id, { action: 'create', permit: { deadline: Number(deadline), signature } }),
        ),
      );
    });

  const total = sum(agreement.milestones.map((m) => m.amount));
  const open = sum(agreement.milestones.filter((m) => OPEN.includes(m.state)).map((m) => m.amount));

  return (
    <article>
      <h1>{agreement.title}</h1>
      {agreement.description && <p className="lead">{agreement.description}</p>}

      <div className="money">
        <p className="figure">
          {usdc(agreement.status === 'draft' ? total : open)} <small>USDC</small>
        </p>
        <p>
          {agreement.status === 'draft'
            ? 'to be put in escrow'
            : open === 0n
              ? `left in escrow. All ${usdc(total)} has been settled.`
              : `in escrow, of ${usdc(total)}`}
        </p>
        <div className="bar" aria-hidden="true">
          {agreement.milestones.map((m) => (
            <span key={m.index} className={m.state} style={{ flexGrow: Number(m.amount) }} />
          ))}
        </div>
      </div>

      {agreement.status === 'draft' && role === 'client' && (
        <div className="callout">
          <p>
            Your wallet will ask twice: a signature that lets the contract take exactly {usdc(total)} USDC,
            then the payment. {agreement.feeBps / 100}% comes off what the payee receives.
          </p>
          <button className="primary" disabled={locked} onClick={fund}>
            Fund {usdc(total)} USDC
          </button>
        </div>
      )}
      <div role="status" aria-live="polite">
        {busy && <p className="notice">Check your wallet.</p>}
        {waiting && <p className="notice">Sent. Waiting for the chain to confirm it.</p>}
      </div>
      <p className="error" role="alert">
        {error}
      </p>

      <ol className="milestones" aria-label="Milestones">
        {agreement.milestones.map((m) => (
          <li key={m.index}>
            <span className={`mark ${m.state}`} aria-hidden="true" />
            <h2>{m.title}</h2>
            <span className="amount">{usdc(m.amount)}</span>
            <p className="quiet">{explain(m, chainTime)}</p>
            <div className="actions">
              {actionsFor(role, m, chainTime).map(([action, label]) => (
                <button
                  key={action}
                  className={EXPECTED.includes(`${m.state} ${action}`) ? 'primary' : ''}
                  disabled={locked}
                  onClick={() => act(action, { milestone: m.index })}
                >
                  {label}
                </button>
              ))}
              {role === 'arbiter' && m.state === 'disputed' && (
                <Split
                  label="Payee gets"
                  max={BigInt(m.amount)}
                  submit="Settle dispute"
                  disabled={locked}
                  onSubmit={(payeeAmount) => act('resolve', { milestone: m.index, payeeAmount })}
                />
              )}
            </div>
          </li>
        ))}
      </ol>

      {agreement.status === 'active' && role !== 'arbiter' && (
        <CancelSection
          agreement={agreement}
          address={address}
          open={open}
          locked={locked}
          onAccept={() => act('cancel')}
          onOffer={(payeeAmount) =>
            void run('offer', async ({ sign }) => {
              const path = `/agreements/${id}/cancel-offer`;
              const typedData = await api<TypedDataDefinition>('POST', `${path}/typed-data`, { payeeAmount });
              const { deadline } = typedData.message as { deadline: string };
              await api('POST', path, {
                payeeAmount,
                deadline: Number(deadline),
                signature: await sign(typedData, { payeeAmount: parseUnits(payeeAmount, 6) }),
              });
            })
          }
        />
      )}

      <Details agreement={agreement} />
    </article>
  );
}

function CancelSection(props: {
  agreement: Agreement;
  address: Address;
  open: bigint;
  locked: boolean;
  onAccept: () => void;
  onOffer: (payeeAmount: string) => void;
}) {
  const offer = props.agreement.cancelOffer;
  if (offer && !sameAddress(offer.signer, props.address)) {
    return (
      <section className="callout">
        <p>
          The other side offers to end this now: {usdc(offer.payeeAmount)} to the payee,{' '}
          {usdc(offer.clientAmount)} back to the client. Open until {date(offer.deadline)}.
        </p>
        <button disabled={props.locked} onClick={props.onAccept}>
          Accept and cancel
        </button>
      </section>
    );
  }
  return (
    <details>
      <summary>End this agreement early</summary>
      <p>
        {offer
          ? `You offered ${usdc(offer.payeeAmount)} to the payee. It lapses on ${date(offer.deadline)}, or as soon as any milestone moves.`
          : `Suggest how to split the ${usdc(props.open)} still in escrow. You sign it for free and the other side submits it.`}
      </p>
      <Split
        label="Payee gets"
        max={props.open}
        submit={offer ? 'Replace offer' : 'Sign offer'}
        disabled={props.locked}
        onSubmit={props.onOffer}
      />
    </details>
  );
}

function Split(props: {
  label: string;
  max: bigint;
  submit: string;
  disabled: boolean;
  onSubmit: (payeeAmount: string) => void;
}) {
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    props.onSubmit(new FormData(event.currentTarget).get('payeeAmount') as string);
  };
  return (
    <form className="split" onSubmit={submit}>
      <label>
        {props.label}
        <input
          name="payeeAmount"
          inputMode="decimal"
          pattern="\d{1,12}(\.\d{1,6})?"
          title="An amount like 250 or 250.50"
          placeholder={`up to ${usdc(props.max)}`}
          required
        />
      </label>
      <button disabled={props.disabled}>{props.submit}</button>
    </form>
  );
}

function Details({ agreement }: { agreement: Agreement }) {
  const intact = keccak256(stringToBytes(agreement.terms)) === agreement.termsHash;
  return (
    <div className="columns">
      <section>
        <h2>Terms</h2>
        <dl>
          <dt>Client</dt>
          <dd title={agreement.client}>{short(agreement.client)}</dd>
          <dt>Payee</dt>
          <dd title={agreement.payee}>{short(agreement.payee)}</dd>
          <dt>Arbiter</dt>
          <dd title={agreement.arbiter}>{short(agreement.arbiter)}</dd>
          <dt>Review time</dt>
          <dd>{agreement.reviewWindow / 86_400} days</dd>
          <dt>Fee</dt>
          <dd>{agreement.feeBps / 100}% of what the payee gets</dd>
          <dt>Terms hash</dt>
          <dd title={agreement.termsHash}>
            {short(agreement.termsHash)} {intact ? '(matches the text)' : '(does not match the text)'}
          </dd>
        </dl>
        <details>
          <summary>Exact text behind the hash</summary>
          <pre>{agreement.terms}</pre>
        </details>
      </section>
      <section>
        <h2>On chain</h2>
        {agreement.activity.length === 0 && <p className="quiet">Nothing yet.</p>}
        <ol className="activity">
          {agreement.activity.map((a) => (
            <li key={`${a.txHash}${a.event}${a.milestone}`}>
              <span>
                {EVENTS[a.event] ?? a.event}
                {a.milestone !== null && `: ${agreement.milestones[a.milestone]?.title}`}
              </span>
              <span className="quiet" title={a.txHash}>
                {dateTime(a.at)}, {short(a.txHash)}
              </span>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}

const EVENTS: Record<string, string> = {
  AgreementCreated: 'Funded',
  MilestoneStarted: 'Started',
  MilestoneDelivered: 'Delivered',
  MilestoneReleased: 'Paid out',
  MilestoneRefunded: 'Refunded',
  DisputeOpened: 'Dispute opened',
  DisputeResolved: 'Dispute settled',
  AgreementCancelled: 'Cancelled by both sides',
  CancelSignaturesRevoked: 'Cancel offers withdrawn',
};

const prepare = (id: string, body: object) =>
  api<PreparedTransaction>('POST', `/agreements/${id}/transactions`, body);

const sum = (amounts: string[]) => amounts.reduce((total, amount) => total + BigInt(amount), 0n);

/** Mirrors the state table in docs/contract.md. */
function actionsFor(role: Role, m: Milestone, now: number): [action: string, label: string][] {
  const overdue = m.actBy !== null && now > m.actBy;
  const actions: [Role[], boolean, string, string][] = [
    [['payee'], m.state === 'funded' && now <= m.startBy, 'start', 'Start work'],
    [['payee'], m.state === 'started', 'deliver', 'Hand over'],
    [['payee'], m.state === 'delivered' && overdue, 'claim', 'Claim payment'],
    [['client'], m.state === 'funded' && now > m.startBy, 'refund', 'Take it back'],
    [
      ['client'],
      ['funded', 'started', 'delivered'].includes(m.state),
      'release',
      m.state === 'delivered' ? 'Accept and pay' : 'Pay early',
    ],
    [
      ['client', 'payee'],
      m.state === 'started' || (m.state === 'delivered' && !overdue),
      'dispute',
      'Dispute',
    ],
    [['client', 'payee'], m.state === 'disputed' && overdue, 'settle', 'Split evenly'],
  ];
  return actions
    .filter(([roles, allowed]) => allowed && roles.includes(role))
    .map(([, , a, label]) => [a, label]);
}

function explain(m: Milestone, now: number): string {
  const overdue = m.actBy !== null && now > m.actBy;
  const paid = `${usdc(m.payeeAmount ?? '0')} to the payee`;
  switch (m.state) {
    case 'planned':
      return `Payee starts by ${date(m.startBy)}`;
    case 'funded':
      return now > m.startBy
        ? 'Not started in time. The client can take it back.'
        : `Funded. Payee starts by ${date(m.startBy)}`;
    case 'started':
      return 'In progress';
    case 'delivered':
      return overdue
        ? 'The client did not answer in time. The payee can claim it.'
        : `Handed over. Client answers by ${dateTime(m.actBy!)}`;
    case 'disputed':
      return overdue ? 'The arbiter ran out of time.' : `In dispute. Arbiter decides by ${date(m.actBy!)}`;
    case 'released':
      return `Paid, ${paid}`;
    case 'resolved':
      return `Dispute settled, ${paid}, ${usdc(m.clientAmount ?? '0')} to the client`;
    case 'refunded':
      return 'Returned to the client';
    case 'cancelled':
      return 'Cancelled by both sides';
  }
}
