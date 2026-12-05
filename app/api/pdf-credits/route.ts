import { NextResponse } from 'next/server';
import { getServerSupabase } from '@/lib/supabase/server';
import { getServiceSupabase } from '@/lib/supabase/service';
import { enforcedPlanId } from '@/lib/plans';
import { resolveTeamContext } from '@/lib/teams';
import { isAdmin } from '@/lib/admin';
import { PDF_MAX_QUANTITY, PDF_PRICE_TIERS, creditBalance, trialStatus } from '@/lib/pdf-credits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// The caller's pay-per-use PDF state: whether their plan charges per check,
// the free first-month check, credits left and the price per check by quantity.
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
  const [credits, lookupCredits, trial, lookupTrial] = await Promise.all([
    creditBalance(svc, user.id, 'pdf'), creditBalance(svc, user.id, 'lookup'),
    trialStatus(svc, user, 'forensics'), trialStatus(svc, user, 'quick'),
  ]);
  // History for Plan & billing: every purchase, and the latest uses.
  const [{ data: buys }, { data: uses }] = await Promise.all([
    svc.from('pdf_credits').select('delta, amount_cents, created_at').eq('user_id', user.id).eq('reason', 'purchase').eq('kind', 'pdf').order('created_at', { ascending: false }).limit(100),
    svc.from('pdf_credits').select('kind, created_at').eq('user_id', user.id).eq('reason', 'use').order('created_at', { ascending: false }).limit(20),
  ]);
  const history = {
    purchases: (buys || []).map((r: any) => ({ at: r.created_at, quantity: r.delta, amountCents: r.amount_cents })),
    uses: (uses || []).map((r: any) => ({ at: r.created_at, kind: r.kind })),
  };
  return NextResponse.json({ payPerUse, credits, lookupCredits, trial, lookupTrial, tiers: PDF_PRICE_TIERS, maxQuantity: PDF_MAX_QUANTITY, history });
}
