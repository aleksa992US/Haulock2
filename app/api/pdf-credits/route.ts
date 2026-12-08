import { NextResponse } from 'next/server';
import { getServerSupabase } from '@/lib/supabase/server';
import { getServiceSupabase } from '@/lib/supabase/service';
import { enforcedPlanId } from '@/lib/plans';
import { resolveTeamContext } from '@/lib/teams';
import { isAdmin } from '@/lib/admin';
import { PAYG_PRODUCTS, PDF_MAX_QUANTITY, PDF_PRICE_TIERS, creditBalance, trialStatus } from '@/lib/pdf-credits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// The caller's Pay as you go state: whether their plan charges per load,
// the free first-month checks, credits left of each kind and the price per
// load by quantity.
export async function GET() {
  const supabase = getServerSupabase();
  if (!supabase) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
  const { data: userData } = await supabase.auth.getUser();
  const user = userData?.user;
  if (!user) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  const svc = getServiceSupabase();
  if (!svc) return NextResponse.json({ error: 'Service role not configured' }, { status: 500 });

  const ctx = await resolveTeamContext(user.id, enforcedPlanId(user));
  const payPerUse = ctx.effectivePlan.limits.pdfForensics === 0 && !(await isAdmin(user.email));
  const [credits, lookupCredits, rateConCredits, planCredits, trial, lookupTrial, rateConTrial] = await Promise.all([
    creditBalance(svc, user.id, 'pdf'), creditBalance(svc, user.id, 'lookup'),
    creditBalance(svc, user.id, 'ratecon'), creditBalance(svc, user.id, 'plan'),
    trialStatus(svc, user, 'forensics'), trialStatus(svc, user, 'quick'), trialStatus(svc, user, 'ratecon'),
  ]);
  // History for Plan & billing: every purchase, and the latest uses.
  // A full load's purchase also has a 'plan' row; a PDF forensics check's doesn't.
  const [{ data: buys }, { data: uses }, { data: loadBuys }] = await Promise.all([
    svc.from('pdf_credits').select('delta, amount_cents, created_at, stripe_session_id').eq('user_id', user.id).eq('reason', 'purchase').eq('kind', 'pdf').order('created_at', { ascending: false }).limit(100),
    svc.from('pdf_credits').select('kind, created_at').eq('user_id', user.id).eq('reason', 'use').order('created_at', { ascending: false }).limit(20),
    svc.from('pdf_credits').select('stripe_session_id').eq('user_id', user.id).eq('reason', 'purchase').eq('kind', 'plan').limit(100),
  ]);
  const loadSessions = new Set((loadBuys || []).map((r: any) => r.stripe_session_id).filter(Boolean));
  const history = {
    purchases: (buys || []).map((r: any) => ({ at: r.created_at, quantity: r.delta, amountCents: r.amount_cents, product: r.stripe_session_id && loadSessions.has(r.stripe_session_id) ? 'load' : 'pdf' })),
    uses: (uses || []).map((r: any) => ({ at: r.created_at, kind: r.kind })),
  };
  return NextResponse.json({ payPerUse, credits, lookupCredits, rateConCredits, planCredits, trial, lookupTrial, rateConTrial, tiers: PDF_PRICE_TIERS, loadTiers: PAYG_PRODUCTS.load.tiers, maxQuantity: PDF_MAX_QUANTITY, history });
}
