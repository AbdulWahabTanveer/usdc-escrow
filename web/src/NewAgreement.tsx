import { useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, type Agreement } from './api';
import { readable } from './wallet';

const local = JSON.parse(import.meta.env.VITE_LOCAL_WALLETS ?? '{}') as Record<string, string | undefined>;
const inTwoWeeks = () => new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);

export function NewAgreement({ onDone, onCancel }: { onDone: (id: string) => void; onCancel: () => void }) {
  const queries = useQueryClient();
  const [rows, setRows] = useState([0]);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => (form.get(name) as string).trim();
    setError(null);
    try {
      const { id } = await api<Agreement>('POST', '/agreements', {
        title: text('title'),
        description: text('description'),
        payee: text('payee'),
        arbiter: text('arbiter'),
        reviewDays: Number(text('reviewDays')),
        milestones: rows.map((key) => ({
          title: text(`title-${key}`),
          amount: text(`amount-${key}`),
          startBy: new Date(`${text(`startBy-${key}`)}T23:59:59`).toISOString(),
        })),
      });
      await queries.invalidateQueries({ queryKey: ['agreements'] });
      onDone(id);
    } catch (e) {
      setError(readable(e));
    }
  };

  return (
    <form className="draft" onSubmit={(event) => void submit(event)}>
      <h1>New agreement</h1>
      <p className="lead">You are the client. Nothing moves until you fund it on the next screen.</p>
      <label>
        Title
        <input name="title" required minLength={3} maxLength={120} autoFocus />
      </label>
      <label>
        What is being delivered
        <textarea name="description" rows={3} maxLength={4000} />
      </label>
      <div className="pair">
        <Address name="payee" label="Payee address" />
        <Address name="arbiter" label="Arbiter address" />
      </div>
      <label className="narrow">
        Days to review each delivery
        <input name="reviewDays" type="number" min={1} max={30} defaultValue={7} required />
      </label>

      <fieldset>
        <legend>Milestones</legend>
        {rows.map((key, i) => (
          <div className="row" key={key}>
            <label>
              Milestone {i + 1}
              <input name={`title-${key}`} required maxLength={120} />
            </label>
            <label>
              USDC
              <input
                name={`amount-${key}`}
                inputMode="decimal"
                pattern="\d{1,12}(\.\d{1,6})?"
                title="An amount like 1000 or 1000.50"
                required
              />
            </label>
            <label>
              Start by
              <input name={`startBy-${key}`} type="date" defaultValue={inTwoWeeks()} required />
            </label>
            {rows.length > 1 && (
              <button
                type="button"
                className="plain"
                aria-label={`Remove milestone ${i + 1}`}
                onClick={() => setRows(rows.filter((k) => k !== key))}
              >
                Remove
              </button>
            )}
          </div>
        ))}
        {rows.length < 20 && (
          <button type="button" onClick={() => setRows([...rows, Math.max(...rows) + 1])}>
            Add milestone
          </button>
        )}
      </fieldset>

      <p className="error" role="alert">
        {error}
      </p>
      <div className="actions">
        <button className="primary">Save draft</button>
        <button type="button" className="plain" onClick={onCancel}>
          Discard
        </button>
      </div>
    </form>
  );
}

function Address({ name, label }: { name: 'payee' | 'arbiter'; label: string }) {
  return (
    <label>
      {label}
      <input
        name={name}
        required
        pattern="0x[0-9a-fA-F]{40}"
        title="0x followed by 40 characters"
        autoComplete="off"
        spellCheck={false}
        defaultValue={local[name]}
      />
    </label>
  );
}
