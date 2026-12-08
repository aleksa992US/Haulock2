import { NextResponse } from 'next/server';
import { getServerSupabase } from '@/lib/supabase/server';
import { getServiceSupabase } from '@/lib/supabase/service';
import { monthStart, enforcedPlanId } from '@/lib/plans';
import { isAdmin } from '@/lib/admin';
import { resolveTeamContext } from '@/lib/teams';
import { creditBalance, trialStatus, trialWindow } from '@/lib/pdf-credits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const supabase = getServerSupabase();
  if (!supabase) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
  const { data: userData } = await supabase.auth.getUser();
  const user = userData?.user;
  if (!user) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });

  const ctx = await resolveTeamContext(user.id, enforcedPlanId(user));
  const plan = ctx.effectivePlan;
  const since = monthStart().toISOString();

  // Determine which user_ids count toward usage.
  let countableUserIds: string[] = [user.id];
  if (ctx.team) {
    const svc = getServiceSupabase();
    if (svc) {
      const { data: members } = await svc.from('team_members').select('user_id').eq('team_id', ctx.team.id);
      countableUserIds = (members || []).map((m: any) => m.user_id);
    }
  }

  // Service-role reads: RLS on the user's client hides teammates' rows, so
  // team usage showed only the caller's own share. Ids are limited above.
  const db = getServiceSupabase() || supabase;
  const [quick, scans, forensics, coi, watchlist] = await Promise.all([
    db.from('lookups').select('id', { count: 'exact', head: true }).in('user_id', countableUserIds).eq('source', 'quick').gte('created_at', since),
    db.from('lookups').select('id', { count: 'exact', head: true }).in('user_id', countableUserIds).eq('source', 'ratecon').gte('created_at', since),
    db.from('lookups').select('id', { count: 'exact', head: true }).in('user_id', countableUserIds).eq('source', 'forensics').gte('created_at', since),
    db.from('lookups').select('id', { count: 'exact', head: true }).in('user_id', countableUserIds).eq('source', 'coi').gte('created_at', since),
    // Own-company monitoring (data.own) isn't part of the watchlist limit.
    db.from('watchlist').select('id, own:data->own').in('user_id', countableUserIds),
  ]);

  // Pay as you go (lib/pdf-credits.ts): credits left and the free uses of
  // the 30-day trial (1 lookup, 1 PDF scan, 1 full rate con check, 1 load plan).
  const admin = await isAdmin(user.email);
  type Payg = { active: boolean; pdfCredits: number; lookupCredits: number; rateConCredits: number; planCredits: number; trial: { endsAt: string | null; lookup: boolean; pdf: boolean; rateCon: boolean; loadPlan: boolean } };
  let payg: Payg = { active: false, pdfCredits: 0, lookupCredits: 0, rateConCredits: 0, planCredits: 0, trial: { endsAt: null, lookup: false, pdf: false, rateCon: false, loadPlan: false } };
  const svcPay = getServiceSupabase();
  if (plan.id === 'free' && !admin && svcPay) {
    const w = trialWindow(user);
    const plannerMeta = ((user.app_metadata as any)?.planner || {}) as { all?: number; n?: number };
    try {
      const [pdfCredits, lookupCredits, rateConCredits, planCredits, tPdf, tLookup, tRateCon] = await Promise.all([
        creditBalance(svcPay, user.id, 'pdf'), creditBalance(svcPay, user.id, 'lookup'),
        creditBalance(svcPay, user.id, 'ratecon'), creditBalance(svcPay, user.id, 'plan'),
        trialStatus(svcPay, user, 'forensics'), trialStatus(svcPay, user, 'quick'), trialStatus(svcPay, user, 'ratecon'),
      ]);
      payg = { active: true, pdfCredits, lookupCredits, rateConCredits, planCredits, trial: { endsAt: w.endsAt, pdf: tPdf.available, lookup: tLookup.available, rateCon: tRateCon.available, loadPlan: w.open && (plannerMeta.all ?? plannerMeta.n ?? 0) < 1 } };
    } catch { payg = { ...payg, active: true }; }
  }

  return NextResponse.json({
    plan,
    payg,
    isAdmin: admin,
    team: ctx.team ? { id: ctx.team.id, name: ctx.team.name, plan: ctx.team.plan, role: ctx.role, memberCount: countableUserIds.length } : null,
    usage: {
      fmcsaLookups: quick.count ?? 0,
      rateConScans: scans.count ?? 0,
      pdfForensics: forensics.count ?? 0,
      coiChecks: coi.count ?? 0,
      watchlist: ((watchlist as any).data || []).filter((w: any) => w.own !== true).length,
      // Load planner: new loads planned this month (app_metadata.planner).
      loadPlans: (user.app_metadata as any)?.planner?.m === new Date().toISOString().slice(0, 7) ? Number((user.app_metadata as any).planner.n) || 0 : 0,
    },
    periodStart: since,
  });
}
