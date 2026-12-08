import { NextResponse } from 'next/server';
import { getServerSupabase } from '@/lib/supabase/server';
import { getServiceSupabase } from '@/lib/supabase/service';
import { getStripe, HAULOCK_TAG } from '@/lib/stripe';
import { ownedCustomerId } from '@/lib/billing';
import { PAYG_PRODUCTS, PDF_MAX_QUANTITY, paygProduct, pdfQuantity, unitCentsFor } from '@/lib/pdf-credits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Starts a Stripe Checkout payment for N of one product: PDF forensics
// checks (each with a lookup) or full loads (lookup, PDF forensics check,
// full rate con check and load plan), priced per unit by quantity
// (lib/pdf-credits.ts PAYG_PRODUCTS). The price is set here (no Stripe price objects to keep in sync); the credits are added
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

  const body = await req.json().catch(() => null) as { quantity?: number; product?: string } | null;
  const product = paygProduct(body?.product);
  const qty = pdfQuantity(body?.quantity);
  if (!qty) return NextResponse.json({ error: `Choose between 1 and ${PDF_MAX_QUANTITY}.` }, { status: 400 });
  const unit = unitCentsFor(qty, product);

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
    const meta = { ...HAULOCK_TAG, kind: 'pdf_credits', payg_product: product, user_id: me.id, credits: String(qty), unit_cents: String(unit) };
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer: customerId,
      client_reference_id: me.id,
      line_items: [{
        quantity: qty,
        price_data: {
          currency: 'usd',
          unit_amount: unit,
          product_data: { name: PAYG_PRODUCTS[product].name, description: PAYG_PRODUCTS[product].description },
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
