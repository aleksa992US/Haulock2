import { NextResponse } from 'next/server';
import { getServerSupabase } from '@/lib/supabase/server';
import { getServiceSupabase } from '@/lib/supabase/service';
import { isAdmin } from '@/lib/admin';
import { getStripe } from '@/lib/stripe';
import { isPaygSession } from '@/lib/revenue';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Admin-only. Every Pay as you go purchase (PDF forensics checks), one row
// per payment, for the Sales page's "PDF forensics payments" tab.
//
// The list comes from our own ledger (pdf_credits, reason 'purchase', kind
// 'pdf': one row per paid Checkout Session), so it works even if the Stripe
// key can't read payments. Stripe then adds what only it knows: the fee,
// refunds, and any paid session whose credits were never added (shown as
// "Not credited" so it can be fixed).

type Payment = {
  sessionId: string | null;
  paymentId: string | null;
  at: string;
  userId: string | null;
  email: string | null;
  name: string | null;
  quantity: number;
  product: 'pdf' | 'load';   // PDF forensics checks, or full loads
  amount: number;
  refunded: number;
  fee: number | null;
  credited: boolean;
};

const MAX_ROWS = 5000;

async function selectAll(build: (from: number, to: number) => any): Promise<any[]> {
  const out: any[] = [];
  for (let from = 0; from < MAX_ROWS; from += 1000) {
    const { data, error } = await build(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

export async function GET() {
  const supabase = getServerSupabase();
  if (!supabase) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
  const { data: userData } = await supabase.auth.getUser();
  const me = userData?.user;
  if (!me) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  if (!(await isAdmin(me.email))) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const svc = getServiceSupabase();
  if (!svc) return NextResponse.json({ error: 'Service role not configured' }, { status: 500 });

  let buys: any[];
  let uses: any[];
  let loadRows: any[];
  try {
    [buys, uses, loadRows] = await Promise.all([
      selectAll((a, b) => svc.from('pdf_credits').select('id, user_id, delta, amount_cents, stripe_session_id, created_at').eq('reason', 'purchase').eq('kind', 'pdf').order('id', { ascending: false }).range(a, b)),
      selectAll((a, b) => svc.from('pdf_credits').select('id, user_id').eq('reason', 'use').eq('kind', 'pdf').order('id').range(a, b)),
      // A full load also adds a 'plan' credit; a PDF forensics check doesn't.
      selectAll((a, b) => svc.from('pdf_credits').select('stripe_session_id').eq('reason', 'purchase').eq('kind', 'plan').order('id').range(a, b)),
    ]);
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || 'Failed to load purchases' }, { status: 500 });
  }

  const loadSessions = new Set(loadRows.map((r) => r.stripe_session_id).filter(Boolean));
  const payments: Payment[] = buys.map((r) => ({
    sessionId: r.stripe_session_id || null,
    paymentId: null,
    at: r.created_at,
    userId: r.user_id,
    email: null,
    name: null,
    quantity: Number(r.delta) || 0,
    product: r.stripe_session_id && loadSessions.has(r.stripe_session_id) ? 'load' : 'pdf',
    amount: Number(r.amount_cents) || 0,
    refunded: 0,
    fee: null,
    credited: true,
  }));
  const bySession = new Map(payments.filter((p) => p.sessionId).map((p) => [p.sessionId as string, p]));

  // Stripe: fees, refunds, the buyer's name and email, and paid sessions
  // missing from the ledger. Only sessions since the first purchase (with a
  // day's margin) are read.
  let stripeNote: string | null = null;
  const stripe = getStripe();
  if (!stripe) {
    stripeNote = 'Stripe is not configured, so Stripe fees and refunds are not shown.';
  } else {
    const oldest = buys.length ? Math.floor(Date.parse(buys[buys.length - 1].created_at) / 1000) - 86_400 : Math.floor(Date.now() / 1000) - 90 * 86_400;
    const read = async (expand: boolean) => {
      const found: any[] = [];
      for await (const s of stripe.checkout.sessions.list({ status: 'complete', limit: 100, created: { gte: oldest }, ...(expand ? { expand: ['data.payment_intent.latest_charge.balance_transaction'] } : {}) }) as any) {
        if (isPaygSession(s)) found.push(s);
        if (found.length >= MAX_ROWS) break;
      }
      return found;
    };
    let sessions: any[] = [];
    try {
      try {
        sessions = await read(true);
      } catch (e: any) {
        if (e?.type !== 'StripePermissionError' && e?.type !== 'StripeInvalidRequestError') throw e;
        sessions = await read(false);
        stripeNote = 'Stripe fees and refunds are not shown: the Stripe key cannot read payment details.';
      }
    } catch (e: any) {
      stripeNote = `Stripe details could not be loaded (${e?.message || 'Stripe error'}). The payments below come from Haulock's own records.`;
    }
    for (const s of sessions) {
      const pi: any = s.payment_intent && typeof s.payment_intent === 'object' ? s.payment_intent : null;
      const charge: any = pi?.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
      const amount = Number(s.amount_total) || 0;
      let p = bySession.get(s.id);
      if (!p) {
        p = {
          sessionId: s.id, paymentId: null, at: new Date(s.created * 1000).toISOString(), userId: s.metadata?.user_id || null,
          email: null, name: null, quantity: Number(s.metadata?.credits) || 0, product: s.metadata?.payg_product === 'load' ? 'load' : 'pdf', amount, refunded: 0, fee: null, credited: false,
        };
        payments.push(p);
        bySession.set(s.id, p);
      }
      p.paymentId = typeof s.payment_intent === 'string' ? s.payment_intent : pi?.id || null;
      p.email = s.customer_details?.email || s.customer_email || null;
      p.name = s.customer_details?.name || null;
      if (charge) {
        p.refunded = Math.min(p.amount, Number(charge.amount_refunded) || 0);
        const fee = charge.balance_transaction && typeof charge.balance_transaction === 'object' ? Number(charge.balance_transaction.fee) : NaN;
        if (Number.isFinite(fee)) p.fee = fee;
      }
    }
  }

  // Emails for buyers Stripe didn't name (or when Stripe couldn't be read).
  const missing = Array.from(new Set(payments.filter((p) => !p.email && p.userId).map((p) => p.userId as string)));
  const emails = new Map<string, string>();
  for (let i = 0; i < missing.length; i += 10) {
    const got = await Promise.all(missing.slice(i, i + 10).map((id) => svc.auth.admin.getUserById(id).then((r) => [id, r.data?.user?.email || ''] as const).catch(() => [id, ''] as const)));
    for (const [id, email] of got) if (email) emails.set(id, email);
  }
  for (const p of payments) if (!p.email && p.userId) p.email = emails.get(p.userId) || null;

  // Checks each buyer has used from what they bought (the free trial check
  // isn't a ledger row, so it doesn't count here).
  const usedBy = new Map<string, number>();
  for (const u of uses) usedBy.set(u.user_id, (usedBy.get(u.user_id) || 0) + 1);
  const boughtBy = new Map<string, number>();
  for (const p of payments) if (p.userId && p.credited) boughtBy.set(p.userId, (boughtBy.get(p.userId) || 0) + p.quantity);

  payments.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const buyers = new Set(payments.map((p) => p.userId || p.email).filter(Boolean));
  const totals = {
    payments: payments.length,
    collected: payments.reduce((s, p) => s + p.amount - p.refunded, 0),
    refunded: payments.reduce((s, p) => s + p.refunded, 0),
    fees: payments.reduce((s, p) => s + (p.fee || 0), 0),
    // Both products include a PDF forensics check, so checksSold counts both.
    checksSold: payments.reduce((s, p) => s + (p.credited ? p.quantity : 0), 0),
    loadsSold: payments.reduce((s, p) => s + (p.credited && p.product === 'load' ? p.quantity : 0), 0),
    checksUsed: Array.from(boughtBy.keys()).reduce((s, id) => s + Math.min(boughtBy.get(id) || 0, usedBy.get(id) || 0), 0),
    buyers: buyers.size,
    notCredited: payments.filter((p) => !p.credited).length,
  };
  return NextResponse.json({
    payments: payments.map((p) => ({ ...p, buyerUsed: p.userId ? usedBy.get(p.userId) || 0 : 0, buyerBought: p.userId ? boughtBy.get(p.userId) || 0 : 0 })),
    totals,
    stripeNote,
    truncated: buys.length >= MAX_ROWS,
  });
}
