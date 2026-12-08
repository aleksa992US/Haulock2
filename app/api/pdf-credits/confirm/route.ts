import { NextResponse } from 'next/server';
import { getServerSupabase } from '@/lib/supabase/server';
import { getServiceSupabase } from '@/lib/supabase/service';
import { getStripe } from '@/lib/stripe';
import { creditBalance, grantPurchase } from '@/lib/pdf-credits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Called when the buyer lands back from Stripe Checkout: adds the credits
// of their paid session (once; the webhook may already have).
export async function POST(req: Request) {
  const stripe = getStripe();
  const svc = getServiceSupabase();
  const supabase = getServerSupabase();
  if (!stripe || !svc || !supabase) return NextResponse.json({ error: 'Not configured' }, { status: 500 });
  const { data: userData } = await supabase.auth.getUser();
  const me = userData?.user;
  if (!me) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });

  const body = await req.json().catch(() => null) as { sessionId?: string } | null;
  const sessionId = String(body?.sessionId || '');
  if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) return NextResponse.json({ error: 'Invalid session' }, { status: 400 });
  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.metadata?.user_id !== me.id) return NextResponse.json({ error: 'This purchase belongs to another account.' }, { status: 403 });
    if (session.payment_status !== 'paid') return NextResponse.json({ ok: false, pending: true, credits: await creditBalance(svc, me.id) });
    const res = await grantPurchase(svc, session);
    return NextResponse.json({ ok: true, added: Number(session.metadata?.credits) || 0, product: session.metadata?.payg_product === 'load' ? 'load' : 'pdf', newlyGranted: res.granted, amountCents: session.amount_total ?? 0, credits: await creditBalance(svc, me.id, 'pdf'), lookupCredits: await creditBalance(svc, me.id, 'lookup'), rateConCredits: await creditBalance(svc, me.id, 'ratecon'), planCredits: await creditBalance(svc, me.id, 'plan') });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Could not confirm the purchase' }, { status: 502 });
  }
}
