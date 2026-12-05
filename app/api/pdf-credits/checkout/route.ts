import { NextResponse } from 'next/server';
import { getServerSupabase } from '@/lib/supabase/server';
import { getServiceSupabase } from '@/lib/supabase/service';
import { getStripe, HAULOCK_TAG } from '@/lib/stripe';
import { ownedCustomerId } from '@/lib/billing';
import { packById } from '@/lib/pdf-credits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Starts a Stripe Checkout payment for a pack of PDF checks. The price is
// set here (no Stripe price objects to keep in sync); the credits are added
// by /api/pdf-credits/confirm when the buyer comes back, and by the
// webhook (checkout.session.completed) as a backup.
export async function POST(req: Request) {
  const stripe = getStripe();
  if (!stripe) return NextResponse.json({ error: 'Stripe is not configured on the server.' }, { status: 500 });
  const supabase = getServerSupabase();
  if (!supabase) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
  const { data: userData } = await supabase.auth.getUser();
  const me = userData?.user;
  if (!me?.email) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });

  const body = await req.json().catch(() => null) as { pack?: string } | null;
  const pack = packById(body?.pack);
  if (!pack) return NextResponse.json({ error: 'Choose a pack of PDF checks.' }, { status: 400 });

  try {
    let customerId = await ownedCustomerId(stripe, me);
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: me.email,
        name: me.user_metadata?.full_name || me.user_metadata?.name || undefined,
        metadata: { ...HAULOCK_TAG, user_id: me.id },
      });
      customerId = customer.id;
      const svc = getServiceSupabase();
      if (svc) await svc.auth.admin.updateUserById(me.id, { user_metadata: { ...(me.user_metadata || {}), stripe_customer_id: customerId } });
    }
    const origin = new URL(req.url).origin;
    const meta = { ...HAULOCK_TAG, kind: 'pdf_credits', user_id: me.id, credits: String(pack.credits), pack: pack.id };
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer: customerId,
      client_reference_id: me.id,
      line_items: [{
        quantity: 1,
        price_data: {
          currency: 'usd',
          unit_amount: pack.cents,
          product_data: { name: `Haulock PDF checks: ${pack.label}`, description: 'Prepaid PDF tamper checks. Credits never expire.' },
        },
      }],
      metadata: meta,
      payment_intent_data: { metadata: meta, statement_descriptor_suffix: 'HAULOCK' },
      success_url: `${origin}/verify?pdf_credits=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/verify?pdf_credits=cancel`,
    });
    return NextResponse.json({ url: session.url });
  } catch (err: any) {
    console.error('[pdf-credits checkout]', err?.message);
    return NextResponse.json({ error: `Checkout could not start: ${err?.message || 'unknown error'}` }, { status: 502 });
  }
}
