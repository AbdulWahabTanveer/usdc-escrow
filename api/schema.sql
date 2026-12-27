-- Applied on every start, so each statement has to be safe to repeat.

create table if not exists login_nonces (
  nonce text primary key,
  expires_at timestamptz not null
);

create table if not exists sessions (
  token_hash text primary key,
  address text not null,
  expires_at timestamptz not null
);

create table if not exists agreements (
  id uuid primary key,
  status text not null default 'draft' check (status in ('draft', 'active', 'completed', 'cancelled')),
  client text not null,
  payee text not null,
  arbiter text not null,
  terms text not null,            -- the exact bytes behind terms_hash
  terms_hash text not null,
  onchain_id numeric(78, 0) unique,
  created_at timestamptz not null default now(),
  unique (client, terms_hash)
);

create table if not exists milestones (
  agreement_id uuid not null references agreements on delete cascade,
  index int not null,
  title text not null,
  amount numeric(30, 0) not null, -- USDC base units
  start_by bigint not null,       -- chain time, seconds
  state text not null default 'planned',
  act_by bigint,
  payee_amount numeric(30, 0),
  client_amount numeric(30, 0),
  primary key (agreement_id, index)
);

create table if not exists cancel_offers (
  agreement_id uuid primary key references agreements on delete cascade,
  signer text not null,
  payee_amount numeric(30, 0) not null,
  client_amount numeric(30, 0) not null,
  deadline bigint not null,
  signature text not null
);

create table if not exists chain_events (
  tx_hash text not null,
  log_index int not null,
  block_number bigint not null,
  block_time bigint not null,
  agreement_id uuid references agreements,
  name text not null,
  args jsonb not null,
  primary key (tx_hash, log_index)
);
create index if not exists chain_events_agreement on chain_events (agreement_id, block_number, log_index);

create table if not exists watcher_cursor (
  id int primary key default 1 check (id = 1),
  block_number bigint not null,
  block_hash text not null
);

create table if not exists webhook_endpoints (
  id uuid primary key,
  owner text not null,
  url text not null,
  created_at timestamptz not null default now()
);

create table if not exists webhook_events (
  id uuid primary key,
  type text not null,
  body text not null              -- stored as sent, so every retry signs the same bytes
);

create table if not exists webhook_deliveries (
  id uuid primary key,
  event_id uuid not null references webhook_events,
  endpoint_id uuid not null references webhook_endpoints on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'delivered', 'dead')),
  attempts int not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_error text,
  created_at timestamptz not null default now(),
  unique (event_id, endpoint_id)
);
create index if not exists webhook_deliveries_due on webhook_deliveries (next_attempt_at) where status = 'pending';
