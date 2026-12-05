-- Pay as you go credits (lib/pdf-credits.ts). A ledger: +N per purchase
-- (one row per Stripe Checkout Session and kind), -1 per use. kind is
-- 'pdf' (PDF scans) or 'lookup' (broker/carrier lookups, which come with
-- every PDF scan bought). The balance of a kind is the sum of delta.
-- Service role only. Safe to run again, and safe on a database that has the
-- first version of this table (without kind).
create table if not exists public.pdf_credits (
  id bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  delta integer not null,
  reason text not null,                 -- 'purchase' | 'use' | 'grant'
  stripe_session_id text,
  amount_cents integer,
  created_at timestamptz not null default now()
);
alter table public.pdf_credits add column if not exists kind text not null default 'pdf';
alter table public.pdf_credits drop constraint if exists pdf_credits_stripe_session_id_key;
create unique index if not exists pdf_credits_session_kind_idx on public.pdf_credits(stripe_session_id, kind);
create index if not exists pdf_credits_user_kind_idx on public.pdf_credits(user_id, kind);
alter table public.pdf_credits enable row level security;
