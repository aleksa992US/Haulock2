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
  return NextResponse.json({ payPerUse, credits, lookupCredits, trial, lookupTrial, tiers: PDF_PRICE_TIERS, maxQuantity: PDF_MAX_QUANTITY });
}
