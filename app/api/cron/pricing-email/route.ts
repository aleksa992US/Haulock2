import { NextResponse } from 'next/server';
import { enforcedPlanId } from '@/lib/plans';
import { authorizeCronOrAdmin } from '@/lib/cron-auth';
import { getServiceSupabase } from '@/lib/supabase/service';
import { getEmailSiteUrl, isResendConfigured, pricingUpdateEmailTemplate, recentlySentTo, sendEmailBatch } from '@/lib/email';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// The Pay as you go notice to existing Free accounts (lib/email.ts pricingUpdateEmailTemplate).
// Not scheduled: an admin sends it once. It is an account notice about the
// Free plan, so it goes to every Free user with a confirmed email, including
// those who turned marketing email off, and never twice (email_log kind).
//   ?dryRun=1                 count recipients, send nothing
//   ?testTo=you@example.com   one [TEST] copy to that address only
//   (no params)               send it
export async function GET(req: Request) { return run(req); }
export async function POST(req: Request) { return run(req); }

async function run(req: Request) {
  const denied = await authorizeCronOrAdmin(req);
  if (denied) return denied;
  if (!isResendConfigured()) return NextResponse.json({ skipped: 'Resend not configured' });
  const url = new URL(req.url);
  const dryRun = url.searchParams.get('dryRun') === '1';
  const siteUrl = getEmailSiteUrl();

  const testTo = (url.searchParams.get('testTo') || '').trim();
  if (testTo) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(testTo)) return NextResponse.json({ error: 'testTo is not an email address' }, { status: 400 });
    const tpl = pricingUpdateEmailTemplate({ firstName: '', recipientEmail: testTo, siteUrl });
    const res = await sendEmailBatch([{ to: testTo, subject: `[TEST] ${tpl.subject}`, html: tpl.html, kind: 'other' }]);
    return NextResponse.json({ ok: true, test: true, to: testTo, ...res });
  }

  const svc = getServiceSupabase();
  if (!svc) return NextResponse.json({ error: 'Service role not configured' }, { status: 500 });
  const users: any[] = [];
  for (let page = 1; ; page += 1) {
    const { data, error } = await svc.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    const batch = data?.users || [];
    users.push(...batch);
    if (batch.length < 1000) break;
  }
  const { data: memberRows } = await svc.from('team_members').select('user_id, teams ( plan )');
  const teamPlan = new Map<string, string>();
  for (const m of (memberRows || []) as any[]) {
    const t = Array.isArray(m.teams) ? m.teams[0] : m.teams;
    if (t?.plan) teamPlan.set(m.user_id, t.plan);
  }
  const already = await recentlySentTo('pricing_update', '2026-01-01T00:00:00Z');

  const skips: Record<string, number> = {};
  const skip = (r: string) => { skips[r] = (skips[r] || 0) + 1; };
  const items: { to: string; subject: string; html: string; kind: 'pricing_update' }[] = [];
  for (const u of users) {
    if (!u?.email) { skip('no-email'); continue; }
    if ((teamPlan.get(u.id) || enforcedPlanId(u)) !== 'free') { skip('paid-plan'); continue; }
    if (!u.email_confirmed_at) { skip('email-not-confirmed'); continue; }
    if (already.has(String(u.email).toLowerCase())) { skip('already-sent'); continue; }
    const meta = u.user_metadata || {};
    const firstName = String(meta.full_name || meta.name || '').trim().split(/\s+/)[0] || '';
    const tpl = pricingUpdateEmailTemplate({ firstName, recipientEmail: u.email, siteUrl });
    items.push({ to: u.email, subject: tpl.subject, html: tpl.html, kind: 'pricing_update' });
  }
  if (dryRun) return NextResponse.json({ ok: true, dryRun, recipients: items.length, skips });
  const res = await sendEmailBatch(items);
  return NextResponse.json({ ok: true, recipients: items.length, ...res, skips });
}
