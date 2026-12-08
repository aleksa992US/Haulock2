import { NextResponse } from 'next/server';
import { saleIsLive } from '@/lib/promo';
import { authorizeCronOrAdmin } from '@/lib/cron-auth';
import { PAUSED_EMAILS } from '@/lib/features';
import { getServiceSupabase } from '@/lib/supabase/service';
import { isResendConfigured } from '@/lib/email';
import { nurtureAudience, sendNurture } from '@/lib/newsletters';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Weekly nurture email to Pay as you go users, with the NEW20 code. Who gets
// it and what it says: lib/newsletters.ts. Runs Tuesdays from Vercel Cron
// unless paused (lib/features.ts PAUSED_EMAILS); Admin → Newsletter can
// preview it and send it by hand. ?dryRun=1 counts recipients.
export async function GET(req: Request) { return run(req); }
export async function POST(req: Request) { return run(req); }

async function run(req: Request) {
  const denied = await authorizeCronOrAdmin(req);
  if (denied) return denied;
  if (PAUSED_EMAILS.has('nurture')) return NextResponse.json({ ok: true, skipped: 'paused (lib/features.ts PAUSED_EMAILS)' });
  // These emails offer NEW20; paused while a sale is on (lib/promo.ts).
  if (saleIsLive()) return NextResponse.json({ ok: true, skipped: 'paused during sale' });
  if (!isResendConfigured()) return NextResponse.json({ skipped: 'Resend not configured' }, { status: 200 });
  const svc = getServiceSupabase();
  if (!svc) return NextResponse.json({ error: 'Service role not configured' }, { status: 500 });

  try {
    if (new URL(req.url).searchParams.get('dryRun') === '1') {
      const a = await nurtureAudience(svc);
      return NextResponse.json({ ok: true, dryRun: true, totalUsers: a.totalUsers, attempted: a.recipients.length, byVersion: a.byVersion, skipReasons: a.skipReasons });
    }
    return NextResponse.json({ ok: true, dryRun: false, ...(await sendNurture(svc)) });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || 'Nurture failed' }, { status: 500 });
  }
}
