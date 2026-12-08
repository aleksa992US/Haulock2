import { NextResponse } from 'next/server';
import { getServerSupabase } from '@/lib/supabase/server';
import { getServiceSupabase } from '@/lib/supabase/service';
import { isAdmin } from '@/lib/admin';
import { isResendConfigured, sendEmail } from '@/lib/email';
import { isAudienceConfigured } from '@/lib/resend-audience';
import {
  NEWSLETTERS, NURTURE_VERSIONS, cleanArticle, digestAudience, digestEmail, fraudAudience, fraudEmail, isNewsletterKey,
  isPaused, nextRun, nurtureAudience, nurtureEmail, sendDigest, sendFraudIssue, sendNurture, writeFraudIssue,
} from '@/lib/newsletters';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Admin → Newsletter: review the scheduled newsletters before they go out.
//   GET                                   each newsletter: paused or not,
//                                         next scheduled run, last send
//   POST { key, action: 'preview' }       the email(s) as they'd be sent,
//                                         and how many people get it
//   POST { key, action: 'render', article }  fraud trends only: the issue
//                                         redrawn after its headline was edited
//   POST { key, action: 'test', ... }     one [TEST] copy to you
//   POST { key, action: 'send', confirm: true, ... }
//                                         send it to everyone now, paused or
//                                         not (the usual "already got it"
//                                         checks still apply)
// For the fraud trends newsletter, preview writes an issue; test and send
// take that issue back ({ article }) so what goes out is what was read.

async function adminUser() {
  const supabase = getServerSupabase();
  if (!supabase) return { error: NextResponse.json({ error: 'Supabase not configured' }, { status: 500 }) };
  const { data } = await supabase.auth.getUser();
  const me = data?.user;
  if (!me?.email) return { error: NextResponse.json({ error: 'Not authenticated' }, { status: 401 }) };
  if (!(await isAdmin(me.email))) return { error: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) };
  return { me };
}

export async function GET() {
  const { error } = await adminUser();
  if (error) return error;
  const svc = getServiceSupabase();
  const list = await Promise.all(NEWSLETTERS.map(async (n) => {
    // The last send: the newest email_log row of this kind, and how many went
    // out within 12 hours before it (one run).
    let last: { at: string; count: number } | null = null;
    if (svc) {
      const { data: newest } = await svc.from('email_log').select('sent_at').eq('kind', n.kind).order('sent_at', { ascending: false }).limit(1);
      const at = newest?.[0]?.sent_at as string | undefined;
      if (at) {
        const from = new Date(Date.parse(at) - 12 * 3_600_000).toISOString();
        const { count } = await svc.from('email_log').select('id', { count: 'exact', head: true }).eq('kind', n.kind).gte('sent_at', from).lte('sent_at', at);
        last = { at, count: count ?? 0 };
      }
    }
    return { key: n.key, name: n.name, schedule: n.schedule, audience: n.audience, paused: isPaused(n.key), nextRun: nextRun(n.day, n.hourUtc), last };
  }));
  return NextResponse.json({ newsletters: list, resend: isResendConfigured(), audience: isAudienceConfigured() });
}

export async function POST(req: Request) {
  const { me, error } = await adminUser();
  if (error) return error;
  if (!isResendConfigured()) return NextResponse.json({ error: 'Resend is not configured (RESEND_API_KEY).' }, { status: 503 });
  const svc = getServiceSupabase();
  if (!svc) return NextResponse.json({ error: 'Service role not configured' }, { status: 500 });

  const body = await req.json().catch(() => null) as any;
  const key = body?.key;
  const action = body?.action;
  if (!isNewsletterKey(key) || !['preview', 'render', 'test', 'send'].includes(action)) return NextResponse.json({ error: 'Unknown newsletter or action' }, { status: 400 });
  if (action === 'send' && body?.confirm !== true) return NextResponse.json({ error: 'Confirm the send.' }, { status: 400 });
  const myEmail = me!.email!;
  const myFirst = String(me!.user_metadata?.full_name || me!.user_metadata?.name || '').trim().split(/\s+/)[0] || '';
  const test = (t: { subject: string; html: string }) => sendEmail({ to: myEmail, subject: `[TEST] ${t.subject}`, html: t.html, kind: 'other' });

  try {
    // ---- Weekly nurture --------------------------------------------------
    if (key === 'nurture') {
      if (action === 'preview') {
        const a = await nurtureAudience(svc);
        const versions = Array.from({ length: NURTURE_VERSIONS }, (_, v) => ({
          version: v, recipients: a.byVersion[v] || 0,
          ...nurtureEmail({ email: myEmail, firstName: myFirst, weekIndex: v }),
        }));
        return NextResponse.json({ ok: true, recipients: a.recipients.length, versions, skipReasons: a.skipReasons });
      }
      if (action === 'test') {
        const v = Math.max(0, Math.min(NURTURE_VERSIONS - 1, Number(body?.version) || 0));
        await test(nurtureEmail({ email: myEmail, firstName: myFirst, weekIndex: v }));
        return NextResponse.json({ ok: true, to: myEmail });
      }
      return NextResponse.json({ ok: true, ...(await sendNurture(svc)) });
    }

    // ---- Weekly digest ----------------------------------------------------
    if (key === 'weekly-digest') {
      if (action === 'preview') {
        const a = await digestAudience(svc);
        // A few real recipients' digests, busiest first.
        const samples = a.items.slice(0, 5).map((it) => ({ to: it.to, lookups: it.stats.lookups, ...digestEmail(it) }));
        return NextResponse.json({ ok: true, recipients: a.items.length, quiet: a.quiet, alreadySent: a.alreadySent, samples });
      }
      if (action === 'test') {
        // The chosen recipient's digest, sent to you.
        const a = await digestAudience(svc, { ignoreAlreadySent: true });
        const it = a.items.find((x) => x.to === body?.sampleTo) || a.items[0];
        if (!it) return NextResponse.json({ error: 'Nobody has activity this week, so there is no digest to send.' }, { status: 400 });
        const t = digestEmail({ ...it, to: myEmail });
        await test({ subject: `${t.subject} (${it.to}'s digest)`, html: t.html });
        return NextResponse.json({ ok: true, to: myEmail });
      }
      return NextResponse.json({ ok: true, ...(await sendDigest(svc)) });
    }

    // ---- Fraud trends -----------------------------------------------------
    if (!isAudienceConfigured()) return NextResponse.json({ error: 'The Resend audience is not configured.' }, { status: 503 });
    if (action === 'preview') {
      const [article, a] = await Promise.all([writeFraudIssue(typeof body?.topic === 'string' && body.topic.trim() ? body.topic.trim() : undefined), fraudAudience(svc)]);
      if (!article) return NextResponse.json({ error: 'The issue could not be written (check ANTHROPIC_API_KEY).' }, { status: 500 });
      return NextResponse.json({ ok: true, recipients: a.recipients.length, skippedOptOut: a.skippedOptOut, skippedAlreadySent: a.skippedAlreadySent, article, ...fraudEmail(article, myEmail) });
    }
    const article = cleanArticle(body?.article);
    if (!article) return NextResponse.json({ error: 'Write the issue first (Preview), then send it.' }, { status: 400 });
    if (action === 'render') return NextResponse.json({ ok: true, ...fraudEmail(article, myEmail) });
    if (action === 'test') {
      await test(fraudEmail(article, myEmail));
      return NextResponse.json({ ok: true, to: myEmail });
    }
    return NextResponse.json({ ok: true, ...(await sendFraudIssue(svc, article)) });
  } catch (e: any) {
    console.error('[admin/newsletters]', key, action, e?.message);
    return NextResponse.json({ error: e?.message || 'Failed' }, { status: 500 });
  }
}
