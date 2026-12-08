import { NextResponse } from 'next/server';
import { authorizeCronOrAdmin } from '@/lib/cron-auth';
import { PAUSED_EMAILS } from '@/lib/features';
import { getServiceSupabase } from '@/lib/supabase/service';
import { isResendConfigured } from '@/lib/email';
import { digestAudience, sendDigest } from '@/lib/newsletters';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Weekly digest: each user's own lookups and watchlist changes from the past
// 7 days (lib/newsletters.ts). Runs Mondays from Vercel Cron unless paused
// (lib/features.ts PAUSED_EMAILS); Admin → Newsletter can preview it and
// send it by hand. ?dryRun=1 counts recipients; ?skipQuiet=0 includes users
// with no activity.
export async function GET(req: Request) { return run(req); }
export async function POST(req: Request) { return run(req); }

async function run(req: Request) {
  const denied = await authorizeCronOrAdmin(req);
  if (denied) return denied;
  if (PAUSED_EMAILS.has('weekly-digest')) return NextResponse.json({ ok: true, skipped: 'paused (lib/features.ts PAUSED_EMAILS)' });
  if (!isResendConfigured()) return NextResponse.json({ error: 'Resend not configured' }, { status: 503 });
  const svc = getServiceSupabase();
  if (!svc) return NextResponse.json({ error: 'Service role not configured' }, { status: 500 });

  const url = new URL(req.url);
  const skipQuiet = url.searchParams.get('skipQuiet') !== '0';
  try {
    if (url.searchParams.get('dryRun') === '1') {
      const a = await digestAudience(svc, { skipQuiet, ignoreAlreadySent: true });
      return NextResponse.json({ ok: true, dryRun: true, recipients: a.items.length, skipped: a.quiet, totalUsers: a.totalUsers, sample: a.items.slice(0, 5).map((i) => ({ to: i.to, stats: i.stats })) });
    }
    return NextResponse.json({ ok: true, dryRun: false, ...(await sendDigest(svc, { skipQuiet })) });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || 'Digest failed' }, { status: 500 });
  }
}
