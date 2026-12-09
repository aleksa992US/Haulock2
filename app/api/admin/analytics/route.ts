import { NextResponse } from 'next/server';
import { getServerSupabase } from '@/lib/supabase/server';
import { getServiceSupabase } from '@/lib/supabase/service';
import { isAdmin } from '@/lib/admin';
import { enforcedPlanId } from '@/lib/plans';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Admin-only. Growth and funnel numbers from our own database, for the
// "Stats & analytics" tab: sign-ups and checks per day, the same totals for
// the period before (to compare), load plans, and a funnel for the people
// who signed up in the period. Admin accounts are left out of every number,
// so our own testing doesn't count. Days are Eastern time.

const TZ = 'America/New_York';
const dayKey = (d: Date | string) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(d));

// lookups.source → what the chart calls it. 'auto' (own-company refreshes)
// is background work, not a check someone ran, so it isn't counted.
const CHECKS = { quick: 'lookups', forensics: 'pdf', ratecon: 'ratecon', coi: 'coi' } as const;
type CheckKey = (typeof CHECKS)[keyof typeof CHECKS];
const CHECK_KEYS: CheckKey[] = ['lookups', 'pdf', 'ratecon', 'coi'];

async function fetchAll<T>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>, cap = 100_000): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; from < cap; from += 1000) {
    const { data, error } = await page(from, from + 999);
    if (error) throw new Error(error.message || String(error));
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

export async function GET(req: Request) {
  const supabase = getServerSupabase();
  if (!supabase) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
  const { data: userData } = await supabase.auth.getUser();
  const me = userData?.user;
  if (!me) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  if (!(await isAdmin(me.email))) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const svc = getServiceSupabase();
  if (!svc) return NextResponse.json({ error: 'Service role not configured' }, { status: 500 });

  const asked = Number(new URL(req.url).searchParams.get('days'));
  const days = [7, 30, 90].includes(asked) ? asked : 30;

  // The last `days` calendar days, today included, and the period before.
  const keys: string[] = [];
  for (let i = days - 1; i >= 0; i -= 1) keys.push(dayKey(new Date(Date.now() - i * 86_400_000)));
  const first = keys[0];
  const prevFirst = dayKey(new Date(Date.now() - (2 * days - 1) * 86_400_000));
  // Fetch a day extra on each side of the window; rows are then bucketed by
  // their Eastern day, which is what decides whether they count.
  const fetchSince = new Date(Date.now() - (2 * days + 1) * 86_400_000).toISOString();
  const inWindow = (k: string) => k >= first;
  const inPrev = (k: string) => k >= prevFirst && k < first;

  const authUsers: any[] = [];
  try {
    for (let page = 1; ; page += 1) {
      const { data, error } = await svc.auth.admin.listUsers({ perPage: 1000, page });
      if (error) throw error;
      const batch = data?.users || [];
      authUsers.push(...batch);
      if (batch.length < 1000) break;
    }
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || 'Could not list users' }, { status: 500 });
  }

  let lookups: any[], purchases: any[], adminRows: any[];
  try {
    [lookups, purchases, adminRows] = await Promise.all([
      fetchAll<any>((a, b) => svc.from('lookups').select('user_id, source, created_at').gte('created_at', fetchSince).in('source', Object.keys(CHECKS)).order('created_at').range(a, b)),
      fetchAll<any>((a, b) => svc.from('pdf_credits').select('user_id, kind, amount_cents, stripe_session_id, created_at').eq('reason', 'purchase').order('id').range(a, b)),
      fetchAll<any>((a, b) => svc.from('admins').select('email').range(a, b)),
    ]);
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || 'Query failed' }, { status: 500 });
  }

  const adminEmails = new Set(adminRows.map((r) => String(r.email || '').toLowerCase()));
  const adminIds = new Set(authUsers.filter((u) => adminEmails.has(String(u.email || '').toLowerCase())).map((u) => u.id));
  const users = authUsers.filter((u) => !adminIds.has(u.id));

  // Per-day rows for the chart.
  const blank = () => ({ signups: 0, lookups: 0, pdf: 0, ratecon: 0, coi: 0 });
  const byDay = new Map(keys.map((k) => [k, { day: k, ...blank() }]));
  const total = blank();
  const prev = blank();
  const activeNow = new Set<string>();
  const activePrev = new Set<string>();
  const checkedBy = new Set<string>();

  for (const u of users) {
    const k = dayKey(u.created_at);
    if (inWindow(k)) { total.signups += 1; byDay.get(k) && (byDay.get(k)!.signups += 1); }
    else if (inPrev(k)) prev.signups += 1;
  }
  for (const l of lookups) {
    if (adminIds.has(l.user_id)) continue;
    const c = (CHECKS as any)[l.source] as CheckKey | undefined;
    if (!c) continue;
    const k = dayKey(l.created_at);
    if (inWindow(k)) {
      total[c] += 1;
      const row = byDay.get(k);
      if (row) row[c] += 1;
      activeNow.add(l.user_id);
      checkedBy.add(l.user_id);
    } else if (inPrev(k)) {
      prev[c] += 1;
      activePrev.add(l.user_id);
    }
  }

  // Load plans are counted per user in app_metadata.planner, by month, not
  // logged per day: n = this month (when m is this month), all = all time.
  const month = new Date().toISOString().slice(0, 7);
  let plansMonth = 0;
  let plansAll = 0;
  const plannedBy = new Set<string>();
  for (const u of users) {
    const p = u.app_metadata?.planner;
    if (!p) continue;
    const all = Number(p.all ?? p.n) || 0;
    plansAll += all;
    if (p.m === month) plansMonth += Number(p.n) || 0;
    if (all > 0) plannedBy.add(u.id);
  }

  // Pay as you go sales from the credits ledger. One row per Checkout Session
  // and kind; a full load also has a 'plan' row, so 'pdf' rows are the orders.
  const loadSessions = new Set(purchases.filter((r) => r.kind === 'plan' && r.stripe_session_id).map((r) => r.stripe_session_id));
  const buyers = new Set<string>();
  const sales = { orders: 0, cents: 0, pdfOrders: 0, loadOrders: 0, prevOrders: 0, prevCents: 0 };
  for (const r of purchases) {
    if (r.kind !== 'pdf' || adminIds.has(r.user_id)) continue;
    const cents = Number(r.amount_cents) || 0;
    if (cents > 0) buyers.add(r.user_id);
    const k = dayKey(r.created_at);
    if (inWindow(k)) {
      sales.orders += 1; sales.cents += cents;
      if (r.stripe_session_id && loadSessions.has(r.stripe_session_id)) sales.loadOrders += 1; else sales.pdfOrders += 1;
    } else if (inPrev(k)) { sales.prevOrders += 1; sales.prevCents += cents; }
  }

  // Funnel: people who signed up in the period → ran any check or load plan
  // → paid (bought credits, or are on a paid plan that wasn't granted by hand).
  const cohort = users.filter((u) => inWindow(dayKey(u.created_at)));
  const paid = (u: any) => {
    if (buyers.has(u.id)) return true;
    const plan = enforcedPlanId(u);
    return plan !== 'free' && u.app_metadata?.manual_plan !== plan;
  };
  const funnel = {
    signedUp: cohort.length,
    ranCheck: cohort.filter((u) => checkedBy.has(u.id) || plannedBy.has(u.id)).length,
    paid: cohort.filter(paid).length,
  };

  return NextResponse.json({
    days,
    timezone: TZ,
    daily: keys.map((k) => byDay.get(k)),
    total: { ...total, activeUsers: activeNow.size },
    prev: { ...prev, activeUsers: activePrev.size },
    checks: CHECK_KEYS,
    loadPlans: { thisMonth: plansMonth, allTime: plansAll },
    sales,
    funnel,
    allUsers: users.length,
    computedAt: new Date().toISOString(),
  });
}
