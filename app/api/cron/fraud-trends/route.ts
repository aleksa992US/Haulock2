import { NextResponse } from 'next/server';
import { authorizeCronOrAdmin } from '@/lib/cron-auth';
import { PAUSED_EMAILS } from '@/lib/features';
import { saleIsLive } from '@/lib/promo';
import { isAudienceConfigured } from '@/lib/resend-audience';
import { isResendConfigured, sendEmail } from '@/lib/email';
import { getServiceSupabase } from '@/lib/supabase/service';
import { fraudEmail, sendFraudIssue, writeFraudIssue } from '@/lib/newsletters';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// Writing the issue + sending to many contacts can take a while.
export const maxDuration = 300;

// Weekly fraud trends newsletter (lib/newsletters.ts): Claude writes an issue
// from the week's fraud news, and it goes to every subscribed contact. Runs
// Thursdays from Vercel Cron unless paused (lib/features.ts PAUSED_EMAILS).
// Admin → Newsletter writes an issue, shows it, and sends that same issue.
//   ?dryRun=1   write the issue and return it, send nothing
//   ?topic=...  write about this topic instead of the week's
//   ?to=a@b.c   send the issue to this one address only
export async function GET(req: Request) { return run(req); }
export async function POST(req: Request) { return run(req); }

async function run(req: Request) {
  const denied = await authorizeCronOrAdmin(req);
  if (denied) return denied;
  if (PAUSED_EMAILS.has('fraud-trends')) return NextResponse.json({ ok: true, skipped: 'paused (lib/features.ts PAUSED_EMAILS)' });
  // Paused during a sale week (lib/promo.ts): subscribers get the sale emails instead.
  if (saleIsLive()) return NextResponse.json({ ok: true, skipped: 'paused during sale' });
  if (!isResendConfigured() || !isAudienceConfigured()) return NextResponse.json({ error: 'Resend not configured' }, { status: 503 });

  const url = new URL(req.url);
  const dryRun = url.searchParams.get('dryRun') === '1';
  const testTo = url.searchParams.get('to');
  try {
    const article = await writeFraudIssue(url.searchParams.get('topic') || undefined);
    if (!article) return NextResponse.json({ error: 'Article generation failed (check ANTHROPIC_API_KEY).' }, { status: 500 });
    if (dryRun) return NextResponse.json({ ok: true, dryRun: true, topic: article.topic, article });
    if (testTo) {
      const to = testTo.trim().toLowerCase();
      await sendEmail({ to, ...fraudEmail(article, to), kind: 'fraud_trends' });
      return NextResponse.json({ ok: true, topic: article.topic, title: article.title, sent: 1, totalRecipients: 1 });
    }
    const res = await sendFraudIssue(getServiceSupabase(), article);
    return NextResponse.json({ ok: true, topic: article.topic, title: article.title, sources: article.sources.length, ...res });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || 'Fraud trends failed' }, { status: 500 });
  }
}
