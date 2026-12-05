-- Prepaid PDF checks for the Free plan (lib/pdf-credits.ts). A ledger:
-- +N per purchase (one row per Stripe Checkout Session), -1 per check.
-- The balance is the sum of delta. Service role only.
create table if not exists public.pdf_credits (
  id bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  delta integer not null,
  reason text not null,                 -- 'purchase' | 'use' | 'grant'
  stripe_session_id text unique,        -- purchases: never granted twice
  amount_cents integer,
  created_at timestamptz not null default now()
);
create index if not exists pdf_credits_user_idx on public.pdf_credits(user_id);
alter table public.pdf_credits enable row level security;
