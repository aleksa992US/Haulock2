import { NextResponse } from 'next/server';
import { getServerSupabase } from '@/lib/supabase/server';
import { getServiceSupabase } from '@/lib/supabase/service';
import { monthStart, enforcedPlanId } from '@/lib/plans';
import { isAdmin } from '@/lib/admin';
import { resolveTeamContext } from '@/lib/teams';
import { creditBalance, pdfTrialStatus } from '@/lib/pdf-credits';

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

  // Pay-per-use PDF checks (Free plan): free first-month check and credits.
  const admin = await isAdmin(user.email);
  let pdf: { payPerUse: boolean; credits: number; trialAvailable: boolean; trialEndsAt: string | null } = { payPerUse: false, credits: 0, trialAvailable: false, trialEndsAt: null };
  const svcForPdf = getServiceSupabase();
  if (plan.limits.pdfForensics === 0 && !admin && svcForPdf) {
    try {
      const [credits, trial] = await Promise.all([creditBalance(svcForPdf, user.id), pdfTrialStatus(svcForPdf, user)]);
      pdf = { payPerUse: true, credits, trialAvailable: trial.available, trialEndsAt: trial.endsAt };
    } catch { pdf = { payPerUse: true, credits: 0, trialAvailable: false, trialEndsAt: null }; }
  }

  return NextResponse.json({
    plan,
    pdf,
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
