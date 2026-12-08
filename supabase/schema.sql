-- Haulock schema. Run once in Supabase SQL editor.

create table if not exists public.lookups (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  query text not null,
  name text,
  mc text,
  dot text,
  score int not null default 0,
  verdict text,
  email_query text,
  source text not null default 'quick',
  data jsonb not null,
  created_at timestamptz not null default now()
);

alter table public.lookups add column if not exists source text not null default 'quick';
alter table public.lookups add column if not exists hidden_at timestamptz;

-- Global FMCSA response cache — shared across every user so repeated lookups
-- of the same MC/DOT don't burn FMCSA API quota. Populated by the server.
create table if not exists public.fmcsa_cache (
  cache_key text primary key,
  response jsonb not null,
  cached_at timestamptz not null default now()
);
create index if not exists fmcsa_cache_cached_at_idx on public.fmcsa_cache(cached_at);
alter table public.fmcsa_cache enable row level security;
-- Only the service role writes to this table; no user-facing policies needed.

-- Append-only identity / carrier-state HISTORY. Every successful lookup
-- writes a row HERE if (and only if) the meaningful fields changed since
-- the last row for the same DOT/MC. Over time this becomes a queryable
-- timeline of address changes, authority changes, insurance changes, etc.
-- — the same data BrokerSnapshot sells for $200/mo, generated for free
-- as a side-effect of normal usage.
create table if not exists public.carrier_snapshots (
  id uuid primary key default gen_random_uuid(),
  dot text,
  mc text,
  name text,
  -- Hash of the meaningful fields. Used as a cheap "did anything change?"
  -- check before an insert so we never duplicate a snapshot.
  fingerprint text not null,
  -- The meaningful fields themselves, JSON-serialized. Smaller than the
  -- full FMCSA response and faster to diff.
  data jsonb not null,
  -- Field names that changed vs the previous snapshot for this carrier.
  -- ['initial'] for the first row. Lets us render a clean diff timeline
  -- without reading every prior row.
  changed_fields text[] not null default array[]::text[],
  -- Where the snapshot came from: 'lookup' (real-time user search) or
  -- 'bulk' (nightly FMCSA CSV import — added later).
  source text not null default 'lookup',
  captured_at timestamptz not null default now()
);
create index if not exists carrier_snapshots_dot_captured_idx on public.carrier_snapshots (dot, captured_at desc);
create index if not exists carrier_snapshots_mc_captured_idx  on public.carrier_snapshots (mc, captured_at desc);
alter table public.carrier_snapshots enable row level security;
-- Reads happen through the service role (via /api/carrier-history). No user-facing policies.

-- Third-party historical risk ratings imported from a partner data dump.
-- Stored separately from our own scoring so we never confuse the two; we
-- just surface "rated X in 2021" as a reference signal on the report.
-- Source is intentionally generic (no partner attribution stored) — the
-- public surface is "third-party brokerage rating, 2021".
create table if not exists public.legacy_risk_ratings (
  id uuid primary key default gen_random_uuid(),
  mc text,
  dot text,
  name text,
  risk_overall text,             -- 'Acceptable' | 'Moderate' | 'Unacceptable' | other
  trucks_total int,
  captured_at date not null,
  source text not null default 'partner-2021',
  created_at timestamptz not null default now()
);
create index if not exists legacy_risk_ratings_mc_idx  on public.legacy_risk_ratings(mc)  where mc  is not null;
create index if not exists legacy_risk_ratings_dot_idx on public.legacy_risk_ratings(dot) where dot is not null;
alter table public.legacy_risk_ratings enable row level security;
-- Service role only.

-- Storage-usage RPC for the admin "Storage" panel. Returns the database
-- size + a per-table breakdown so the operator can see when we're getting
-- close to a Supabase plan limit (free=500MB, Pro=8GB) and which tables
-- are eating the most space. Service-role only.
create or replace function public.haulock_storage_stats()
returns jsonb
language sql
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'database_bytes', pg_database_size(current_database()),
    'fetched_at', now(),
    'tables', coalesce((
      select jsonb_agg(t order by t.total_bytes desc)
      from (
        select
          c.relname                     as name,
          pg_total_relation_size(c.oid) as total_bytes,
          pg_relation_size(c.oid)       as data_bytes,
          pg_indexes_size(c.oid)        as index_bytes,
          coalesce(s.n_live_tup, 0)     as row_estimate
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        left join pg_stat_user_tables s
          on s.schemaname = n.nspname and s.relname = c.relname
        where n.nspname = 'public'
          and c.relkind = 'r'
      ) t
    ), '[]'::jsonb)
  );
$$;
revoke execute on function public.haulock_storage_stats() from public;
grant execute on function public.haulock_storage_stats() to service_role;

-- Per-call FMCSA observability log. One row per outgoing call to FMCSA
-- (not per user request — cache hits don't log here).
create table if not exists public.fmcsa_events (
  id bigserial primary key,
  path text,
  status text not null,        -- 'ok' | 'error'
  http_status int,
  duration_ms int,
  error text,
  created_at timestamptz not null default now()
);
create index if not exists fmcsa_events_created_idx on public.fmcsa_events(created_at desc);
alter table public.fmcsa_events enable row level security;
-- Service-role only.

create table if not exists public.api_keys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null default 'API key',
  prefix text not null,
  key_hash text not null unique,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists api_keys_user_idx on public.api_keys(user_id, created_at desc);
create index if not exists api_keys_hash_idx on public.api_keys(key_hash) where revoked_at is null;
alter table public.api_keys enable row level security;
drop policy if exists "api_keys_select_own" on public.api_keys;
drop policy if exists "api_keys_insert_own" on public.api_keys;
drop policy if exists "api_keys_update_own" on public.api_keys;
drop policy if exists "api_keys_delete_own" on public.api_keys;
create policy "api_keys_select_own" on public.api_keys for select using (auth.uid() = user_id);
-- Keys are created and revoked through /api/settings/keys (service role),
-- which checks the plan first.
create policy "api_keys_delete_own" on public.api_keys for delete using (auth.uid() = user_id);

create index if not exists lookups_user_created_idx on public.lookups(user_id, created_at desc);
create index if not exists lookups_user_verdict_idx on public.lookups(user_id, verdict, created_at desc);

alter table public.lookups enable row level security;

drop policy if exists "lookups_select_own" on public.lookups;
drop policy if exists "lookups_insert_own" on public.lookups;
drop policy if exists "lookups_update_own" on public.lookups;
drop policy if exists "lookups_delete_own" on public.lookups;
create policy "lookups_select_own" on public.lookups for select using (auth.uid() = user_id);
-- Writes go through the API with the service role: users must not insert,
-- edit or delete usage rows themselves (monthly limits count them).

create table if not exists public.watchlist (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  mc text,
  dot text,
  name text not null,
  last_score int,
  last_verdict text,
  last_checked timestamptz default now(),
  data jsonb,
  created_at timestamptz not null default now()
);

create unique index if not exists watchlist_unique_broker_idx
  on public.watchlist(user_id, coalesce(mc, ''), coalesce(dot, ''));
create index if not exists watchlist_user_created_idx on public.watchlist(user_id, created_at desc);

alter table public.watchlist enable row level security;

drop policy if exists "watchlist_select_own" on public.watchlist;
drop policy if exists "watchlist_insert_own" on public.watchlist;
drop policy if exists "watchlist_update_own" on public.watchlist;
drop policy if exists "watchlist_delete_own" on public.watchlist;
create policy "watchlist_select_own" on public.watchlist for select using (auth.uid() = user_id);
-- Adds and edits go through /api/watchlist (service role), which enforces
-- the plan's watchlist limit.
create policy "watchlist_delete_own" on public.watchlist for delete using (auth.uid() = user_id);

-- Community fraud reports — visible to all authenticated users.
create table if not exists public.fraud_reports (
  id uuid primary key default gen_random_uuid(),
  reporter_user_id uuid not null references auth.users(id) on delete cascade,
  mc text,
  dot text,
  name text not null,
  type text not null default 'other',
  amount numeric,
  description text,
  created_at timestamptz not null default now()
);

create index if not exists fraud_reports_mc_idx on public.fraud_reports(mc, created_at desc);
create index if not exists fraud_reports_dot_idx on public.fraud_reports(dot, created_at desc);
create index if not exists fraud_reports_recent_idx on public.fraud_reports(created_at desc);

alter table public.fraud_reports enable row level security;

drop policy if exists "fraud_reports_select_authed" on public.fraud_reports;
drop policy if exists "fraud_reports_insert_own" on public.fraud_reports;
drop policy if exists "fraud_reports_delete_own" on public.fraud_reports;
-- Community reports are retired (the API returns 410): no user access.

-- Admins — email-based allow list. Managed server-side only via service role.
create table if not exists public.admins (
  email text primary key,
  created_at timestamptz not null default now(),
  added_by uuid references auth.users(id) on delete set null
);

alter table public.admins enable row level security;
-- Note: no policies — only service_role key can read/write. Client cannot query this table at all.

-- Seed yourself as the first admin (safe to re-run; does nothing if already present).
insert into public.admins (email) values ('aleksa@viceseo.com')
on conflict (email) do nothing;

-- Teams: one team owns a subscription. Members share the team's plan limits.
-- Step A: create all 3 tables first (so policies can reference them).
create table if not exists public.teams (
  id uuid primary key default gen_random_uuid(),
  name text,
  plan text not null default 'free',
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.team_members (
  team_id uuid not null references public.teams(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'member',
  joined_at timestamptz not null default now(),
  primary key (team_id, user_id)
);

create table if not exists public.team_invites (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.teams(id) on delete cascade,
  email text not null,
  token text not null unique,
  invited_by uuid references auth.users(id) on delete set null,
  status text not null default 'pending',
  expires_at timestamptz not null default (now() + interval '14 days'),
  created_at timestamptz not null default now()
);

-- Step B: indexes
create index if not exists teams_owner_idx on public.teams(owner_user_id);
create unique index if not exists team_members_user_unique_idx on public.team_members(user_id);
create unique index if not exists team_invites_pending_unique
  on public.team_invites(team_id, lower(email)) where status = 'pending';
create index if not exists team_invites_email_idx on public.team_invites(lower(email)) where status = 'pending';
create index if not exists team_invites_token_idx on public.team_invites(token);

-- Step C: enable RLS
alter table public.teams enable row level security;
alter table public.team_members enable row level security;
alter table public.team_invites enable row level security;

-- Step D: policies (now safe — all tables exist)
drop policy if exists "teams_select_member" on public.teams;
create policy "teams_select_member" on public.teams for select using (
  owner_user_id = auth.uid()
  or exists (select 1 from public.team_members tm where tm.team_id = id and tm.user_id = auth.uid())
);

drop policy if exists "team_members_select_in_team" on public.team_members;
create policy "team_members_select_in_team" on public.team_members for select using (
  user_id = auth.uid()
  or team_id in (select team_id from public.team_members where user_id = auth.uid())
);

drop policy if exists "team_invites_select_in_team" on public.team_invites;
create policy "team_invites_select_in_team" on public.team_invites for select using (
  team_id in (select team_id from public.team_members where user_id = auth.uid())
);
-- Inserts/updates/deletes for all three tables go through service role (server only).

-- Append-only log of every transactional/newsletter email sent. Powers
-- the admin Newsletter tab: per-contact send count + send history. Service
-- role only (RLS enabled with no user policies).
create table if not exists public.email_log (
  id bigserial primary key,
  to_email text not null,
  subject text,
  kind text,
  resend_id text,
  sent_at timestamptz not null default now(),
  -- filled by the Resend webhook (/api/resend/events), migrations/20261124_email_events.sql
  delivered_at timestamptz,
  opened_at timestamptz,
  clicked_at timestamptz,
  bounced_at timestamptz,
  complained_at timestamptz,
  open_count integer not null default 0,
  click_count integer not null default 0
);
create index if not exists email_log_to_email_idx on public.email_log(lower(to_email));
create index if not exists email_log_resend_id_idx on public.email_log(resend_id);
create index if not exists email_log_kind_sent_at_idx on public.email_log(kind, sent_at desc);
create index if not exists email_log_sent_at_idx on public.email_log(sent_at desc);
alter table public.email_log enable row level security;

-- Support tickets. Users open tickets, see their own conversation thread,
-- and admins reply + change status. Service role handles admin reads/writes;
-- user-side reads are scoped via RLS.
create table if not exists public.support_tickets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  subject text not null,
  status text not null default 'open',  -- 'open' | 'working' | 'solved'
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists support_tickets_user_idx on public.support_tickets(user_id, created_at desc);
create index if not exists support_tickets_status_idx on public.support_tickets(status, updated_at desc);
alter table public.support_tickets enable row level security;
drop policy if exists "support_tickets_select_own" on public.support_tickets;
drop policy if exists "support_tickets_insert_own" on public.support_tickets;
create policy "support_tickets_select_own" on public.support_tickets for select using (auth.uid() = user_id);
create policy "support_tickets_insert_own" on public.support_tickets for insert with check (auth.uid() = user_id);
-- Updates (status changes) go through service role. No user-side update policy.

create table if not exists public.support_messages (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.support_tickets(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  is_admin boolean not null default false,
  body text not null,
  created_at timestamptz not null default now()
);
create index if not exists support_messages_ticket_idx on public.support_messages(ticket_id, created_at);
alter table public.support_messages enable row level security;
drop policy if exists "support_messages_select_own_ticket" on public.support_messages;
drop policy if exists "support_messages_insert_own_ticket" on public.support_messages;
create policy "support_messages_select_own_ticket" on public.support_messages for select using (
  exists (select 1 from public.support_tickets t where t.id = ticket_id and t.user_id = auth.uid())
);
create policy "support_messages_insert_own_ticket" on public.support_messages for insert with check (
  user_id = auth.uid()
  and is_admin = false
  and exists (select 1 from public.support_tickets t where t.id = ticket_id and t.user_id = auth.uid())
);
-- Admin replies go through service role.

-- Abandoned-cart recovery email log. One row per (subscription, kind) so
-- the hourly cron can dedupe — never email the same incomplete sub twice
-- for the same stage. Service role only.
create table if not exists public.cart_recovery_sends (
  id bigserial primary key,
  stripe_subscription_id text not null,
  stripe_customer_id text,
  user_id uuid,
  to_email text not null,
  kind text not null,                  -- 'abandoned_1h' | 'abandoned_7d'
  sent_at timestamptz not null default now(),
  unique (stripe_subscription_id, kind)
);
create index if not exists cart_recovery_sends_email_idx on public.cart_recovery_sends(lower(to_email));
alter table public.cart_recovery_sends enable row level security;
-- Service role only — no user-facing policies.

-- Exit-intent modal observability. One row per (user_id, plan, kind) via
-- a unique index so a user who triggers the modal twice in the same
-- checkout attempt only counts once. Fires from the client and is logged
-- anonymously when the user isn't signed in. Service role only.
create table if not exists public.exit_intent_events (
  id bigserial primary key,
  user_id uuid,
  user_email text,
  plan text,
  billing text,
  kind text not null,                  -- 'shown' | 'claimed' | 'dismissed'
  meta jsonb,
  created_at timestamptz not null default now()
);
create index if not exists exit_intent_events_kind_created_idx on public.exit_intent_events(kind, created_at desc);
create index if not exists exit_intent_events_user_idx on public.exit_intent_events(user_id, created_at desc);
alter table public.exit_intent_events enable row level security;
-- Service role only — no user-facing policies.

-- Affiliate payout requests. Lifetime earnings live in Stripe (we read live
-- via promotion_code → subscription search). This table records the
-- promise-to-pay → paid lifecycle so we know how much of the lifetime we've
-- already settled, and so the affiliate has a permanent payout history.
--
-- Available balance = (live Stripe earnings) − Σ(paid + requested amount_cents).
-- Min request enforced server-side at $100.
create table if not exists public.affiliate_payouts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  amount_cents integer not null check (amount_cents >= 0),
  status text not null default 'requested' check (status in ('requested', 'paid', 'rejected')),
  requested_at timestamptz not null default now(),
  paid_at timestamptz,
  rejected_at timestamptz,
  reject_reason text,
  admin_notes text,
  -- Snapshot at request time so the row is interpretable even after the
  -- affiliate's code is reassigned or the operator changes the commission.
  affiliate_code text,
  redemptions_count integer
);
create index if not exists affiliate_payouts_user_idx on public.affiliate_payouts(user_id, requested_at desc);
create index if not exists affiliate_payouts_status_idx on public.affiliate_payouts(status, requested_at desc);

alter table public.affiliate_payouts enable row level security;

drop policy if exists "affiliate_payouts_select_own" on public.affiliate_payouts;
drop policy if exists "affiliate_payouts_insert_own" on public.affiliate_payouts;
create policy "affiliate_payouts_select_own" on public.affiliate_payouts for select using (auth.uid() = user_id);
-- Payout requests are inserted by /api/affiliate/payouts (service role)
-- after it recomputes the available balance.
-- Updates / admin queries go through the service role and bypass RLS.

-- Forward-to-scan (scan@haulock.com): one row per received email. Used to
-- dedupe Resend webhook retries and to rate-limit free/unknown senders.
-- Stores no email content — sender, document types and outcome only.
create table if not exists public.inbound_scans (
  id uuid primary key default gen_random_uuid(),
  email_id text not null unique,
  from_email text not null,
  user_id uuid references auth.users(id) on delete set null,
  status text not null default 'processing', -- processing | replied | ignored | failed
  tier text,                                 -- full | preview | limit | nothing
  doc_types text[],
  verdict text,
  note text,
  created_at timestamptz not null default now()
);
create index if not exists inbound_scans_from_created_idx on public.inbound_scans (from_email, created_at desc);
-- Server-only table: RLS on with no policies, so only the service role can read/write.
alter table public.inbound_scans enable row level security;

-- Admin Sales tab: one row per user the operator has worked in the sales
-- pipeline — manual stage, private notes, follow-up date. Kept out of
-- user_metadata on purpose so users can never read the notes.
create table if not exists public.sales_leads (
  user_id uuid primary key references auth.users(id) on delete cascade,
  stage text not null default 'new',   -- new | contacted | replied | offer_sent | won | lost
  notes text,
  follow_up_at date,
  last_contacted_at timestamptz,
  updated_by text,
  updated_at timestamptz not null default now()
);
-- Server-only table: RLS on with no policies, so only the service role can read/write.
alter table public.sales_leads enable row level security;

-- Admin Sales tab: saved email templates (the built-in ones live in code).
create table if not exists public.sales_email_templates (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  subject text not null,
  body text not null,
  cta_label text,
  cta_url text,
  show_lookups boolean not null default true,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.sales_email_templates enable row level security;

-- One row per bulk send from the Sales tab, plus one row per recipient so
-- the tab can show history, per-person sends, and who later became paying.
create table if not exists public.sales_campaigns (
  id uuid primary key default gen_random_uuid(),
  subject text not null,
  body text not null,
  cta_label text,
  cta_url text,
  show_lookups boolean not null default true,
  audience text,                        -- e.g. "Hit free limit" or "12 selected"
  status text not null default 'sending', -- sending | sent | failed
  recipients int not null default 0,
  sent int not null default 0,
  failed int not null default 0,
  skipped int not null default 0,
  skip_reasons jsonb,
  created_by text,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists sales_campaigns_created_idx on public.sales_campaigns(created_at desc);
alter table public.sales_campaigns enable row level security;

create table if not exists public.sales_campaign_sends (
  id bigserial primary key,
  campaign_id uuid not null references public.sales_campaigns(id) on delete cascade,
  user_id uuid,
  email text not null,
  status text not null,                 -- sent | failed
  resend_id text,
  error text,
  sent_at timestamptz not null default now()
);
create index if not exists sales_campaign_sends_campaign_idx on public.sales_campaign_sends(campaign_id);
create index if not exists sales_campaign_sends_user_idx on public.sales_campaign_sends(user_id, sent_at desc);
-- Server-only tables: RLS on with no policies, so only the service role can read/write.
alter table public.sales_campaign_sends enable row level security;

-- Admin Sales tab: fresh re-scans of companies shown in sales emails, run
-- from the composer right before sending so an email never shows a stale
-- score. Keyed by company ("mc:123" / "dot:123"), not by user — a public
-- company's current risk, never who searched it. Service role only.
create table if not exists public.sales_rescans (
  key text primary key,
  name text,
  mc text,
  dot text,
  score int,
  verdict text,
  flags jsonb,                         -- [{ sev, title, pts }] critical + warning only
  scanned_at timestamptz not null default now(),
  scanned_by text
);
alter table public.sales_rescans enable row level security;

-- Verified reports: carriers report brokers, brokers report carriers, drivers
-- report the companies they hauled for, and shippers report and can be
-- reported. Only new tables and one private storage bucket; nothing existing
-- changes. Safe to re-run.
--
-- All three tables are server-only: RLS on with no policies, so only the
-- service role (the /api/reports routes) can read or write them.

create table if not exists public.company_reports (
  id uuid primary key default gen_random_uuid(),

  -- Who reported. The row outlives the account: reports stay on record.
  reporter_user_id uuid references auth.users(id) on delete set null,
  reporter_role text not null check (reporter_role in ('carrier', 'broker', 'driver', 'shipper')),
  reporter_name text not null,           -- shown publicly: company name, or the driver's verified name
  reporter_mc text,
  reporter_dot text,
  -- One reporter counts once per company in the score, however many loads
  -- they report: 'dot:123', 'driver:<user id>', 'shipper:<domain>'.
  reporter_key text not null,
  reporter_verified_by text not null,    -- email | domain | code | identity | work_email

  -- Who it's about. Carriers and brokers by USDOT/MC; shippers by name + state.
  subject_type text not null check (subject_type in ('carrier', 'broker', 'shipper')),
  subject_mc text,
  subject_dot text,
  subject_name text not null,
  subject_city text,
  subject_state text,
  subject_key text not null,             -- 'dot:123' | 'mc:123' | 'shipper:<name>|<state>'

  -- What happened: a fixed category, one load, facts.
  category text not null,
  load_ref text not null,
  incident_date date not null,
  amount numeric,
  description text not null,
  -- [{ path, name, type, size }] in the private "report-evidence" bucket.
  evidence jsonb not null default '[]'::jsonb,

  -- The reporter's signed statement that the report is true.
  attested_at timestamptz not null,
  attested_ip text,
  -- Driver chose to withhold their name from the public report; identity is still verified and stored.
  reporter_anonymous boolean not null default false,
  -- Documents proving the reporter drove for / dealt with the company (drivers): same shape and bucket as evidence.
  proof jsonb not null default '[]'::jsonb,

  -- pending → published | rejected; the reporter can withdraw at any time.
  status text not null default 'pending' check (status in ('pending', 'published', 'rejected', 'withdrawn')),
  reviewed_by text,
  reviewed_at timestamptz,
  reject_reason text,
  published_at timestamptz,
  resolved_at timestamptz,               -- the reporter marked it resolved (e.g. paid)
  created_at timestamptz not null default now()
);

-- One report per reporter, per company, per load.
create unique index if not exists company_reports_one_per_load_idx
  on public.company_reports (reporter_key, subject_key, lower(load_ref))
  where status in ('pending', 'published');
create index if not exists company_reports_subject_key_idx on public.company_reports (subject_key, status, published_at desc);
create index if not exists company_reports_subject_dot_idx on public.company_reports (subject_dot) where subject_dot is not null;
create index if not exists company_reports_subject_mc_idx on public.company_reports (subject_mc) where subject_mc is not null;
create index if not exists company_reports_status_idx on public.company_reports (status, created_at desc);
create index if not exists company_reports_reporter_idx on public.company_reports (reporter_user_id, created_at desc);

alter table public.company_reports enable row level security;

-- The reported company's public reply. One per report; it can be edited.
create table if not exists public.company_report_responses (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null unique references public.company_reports(id) on delete cascade,
  responder_user_id uuid references auth.users(id) on delete set null,
  responder_name text not null,
  body text not null,
  disputes boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.company_report_responses enable row level security;

-- Who did what to a report, and when: submitted, published, rejected,
-- unpublished, withdrawn, resolved, responded.
create table if not exists public.company_report_events (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null references public.company_reports(id) on delete cascade,
  actor text,                            -- email of the user or admin
  action text not null,
  note text,
  created_at timestamptz not null default now()
);
create index if not exists company_report_events_report_idx on public.company_report_events (report_id, created_at);

alter table public.company_report_events enable row level security;

-- Supporting documents (rate cons, BOLs, settlements). Private: only admins
-- see them, through short-lived signed links.
insert into storage.buckets (id, name, public)
values ('report-evidence', 'report-evidence', false)
on conflict (id) do nothing;

-- Pay as you go credits (lib/pdf-credits.ts). A ledger: +N per purchase
-- (one row per Stripe Checkout Session and kind), -1 per use. kind is
-- 'pdf' (PDF forensics checks), 'lookup' (broker/carrier lookups), 'ratecon'
-- (full rate con checks) or 'plan' (load plans). A PDF forensics check bought
-- ($2.99) adds 'pdf' + 'lookup'; a full load ($4.99) adds all four. The
-- balance of a kind is the sum of delta.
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
