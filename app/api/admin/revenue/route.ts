import { NextResponse } from 'next/server';
import { getServerSupabase } from '@/lib/supabase/server';
import { isAdmin } from '@/lib/admin';
import { getStripe } from '@/lib/stripe';
import { addInvoice, addPaygSession, emptyTotals, isPaygSession, summarizeRevenue, type RevenueOrder, type RevenueTotals } from '@/lib/revenue';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Admin-only. Money actually collected by Haulock, by month and all-time:
//   - subscriptions: paid invoices (the Stripe account is shared with other
//     products, so only invoices for Haulock prices / subscriptions count);
//   - Pay as you go: paid Checkout Sessions for PDF forensics checks. These
//     are one-time payments, so they have no invoice and need their own list.
// Minus refunds, and minus Stripe's fees for net. Also the newest orders of
// both kinds. Cached for 10 minutes.

const CACHE_MS = 10 * 60 * 1000;
let cache: { at: number; body: any } | null = null;

export async function GET(req: Request) {
  const stripe = getStripe();
  if (!stripe) return NextResponse.json({ error: 'Stripe not configured' }, { status: 500 });
  const supabase = getServerSupabase();
  if (!supabase) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
  const { data: userData } = await supabase.auth.getUser();
  const me = userData?.user;
  if (!me) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  if (!(await isAdmin(me.email))) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  const fresh = new URL(req.url).searchParams.get('fresh') === '1';
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return NextResponse.json({ ...cache.body, cached: true });

  const allTime = emptyTotals();
  const byMonth = new Map<string, RevenueTotals>();
  let scanned = 0;
  let truncated = false;
  const orders: RevenueOrder[] = [];
  try {
    // Auto-paginates every paid invoice; capped so a huge shared account
    // can't hang the admin page.
    for await (const inv of stripe.invoices.list({ status: 'paid', limit: 100, expand: ['data.charge.balance_transaction'] }) as any) {
      scanned += 1;
      if (scanned > 5000) { truncated = true; break; }
      addInvoice(byMonth, allTime, inv, orders);
    }
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || 'Stripe error' }, { status: 502 });
  }

  // Pay as you go purchases. Fees and refunds come from the payment's charge;
  // if the key can't expand it, the amounts still count (fees then read 0).
  let paygNote: string | null = null;
  const paygSessions: any[] = [];
  const listSessions = async (expand: boolean) => {
    paygSessions.length = 0;
    let seen = 0;
    for await (const s of stripe.checkout.sessions.list({ status: 'complete', limit: 100, ...(expand ? { expand: ['data.payment_intent.latest_charge.balance_transaction'] } : {}) }) as any) {
      seen += 1;
      if (seen > 5000) { truncated = true; break; }
      if (isPaygSession(s)) paygSessions.push(s);
    }
  };
  try {
    try {
      await listSessions(true);
    } catch (e: any) {
      if (e?.type !== 'StripePermissionError' && e?.type !== 'StripeInvalidRequestError') throw e;
      await listSessions(false);
      paygNote = 'Stripe fees and refunds for Pay as you go purchases are not included: the Stripe key cannot read payment details.';
    }
    for (const s of paygSessions) addPaygSession(byMonth, allTime, s, orders);
  } catch (e: any) {
    paygNote = `Pay as you go purchases could not be loaded: ${e?.message || 'Stripe error'}`;
  }

  orders.sort((a, b) => b.at - a.at);
  // Money per day for the last 90 days (Eastern time), after refunds, for the
  // sales chart in Admin → Stats & analytics. Cents.
  const dayKey = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(ms));
  const dailyMap = new Map<string, { day: string; subscription: number; payg: number; orders: number }>();
  for (let i = 89; i >= 0; i -= 1) { const k = dayKey(Date.now() - i * 86_400_000); dailyMap.set(k, { day: k, subscription: 0, payg: 0, orders: 0 }); }
  for (const o of orders) {
    const row = dailyMap.get(dayKey(o.at * 1000));
    if (!row) continue;
    row[o.kind === 'payg' ? 'payg' : 'subscription'] += Math.max(0, o.amount - o.refunded);
    row.orders += 1;
  }
  const body = { ...summarizeRevenue(byMonth, allTime), recentOrders: orders.slice(0, 25), daily: Array.from(dailyMap.values()), paygNote, truncated, computedAt: new Date().toISOString() };
  cache = { at: Date.now(), body };
  return NextResponse.json(body);
}
