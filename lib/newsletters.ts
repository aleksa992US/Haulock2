// The scheduled newsletters: who gets each one and what it says, in one
// place, so the cron jobs (app/api/cron/*) and the admin review page
// (Admin → Newsletter, app/api/admin/newsletters) build exactly the same
// emails. A newsletter listed in lib/features.ts PAUSED_EMAILS doesn't send
// on its schedule; an admin can still preview it and send it by hand.

import type { SupabaseClient } from '@supabase/supabase-js';
import { enforcedPlanId } from '@/lib/plans';
import { PAUSED_EMAILS } from '@/lib/features';
import {
  fraudTrendsTemplate, getEmailSiteUrl, nurtureFreeUserTemplate, recentlySentTo, sendEmail, sendEmailBatch,
  weeklyDigestTemplate, type BatchEmail, type DigestStats, type EmailKind,
} from '@/lib/email';
import { listContacts } from '@/lib/resend-audience';
import { generateFraudArticle, pickWeekTopic, searchFraudNews, type FraudArticle } from '@/lib/news-research';

export type NewsletterKey = 'fraud-trends' | 'nurture' | 'weekly-digest';

export const NEWSLETTERS: {
  key: NewsletterKey; name: string; kind: EmailKind; schedule: string;
  // When Vercel Cron runs it (vercel.json): day of week (0 = Sunday), UTC hour.
  day: number; hourUtc: number;
  audience: string;
}[] = [
  { key: 'fraud-trends', name: 'Fraud trends newsletter', kind: 'fraud_trends', schedule: 'Thursdays, 9am ET', day: 4, hourUtc: 14,
    audience: 'Every subscribed newsletter contact, minus accounts that turned the newsletter off and anyone who got an issue in the last 5 days.' },
  { key: 'nurture', name: 'Weekly nurture (NEW20)', kind: 'nurture', schedule: 'Tuesdays, 9am ET', day: 2, hourUtc: 14,
    audience: 'Pay as you go users with a confirmed email, 3+ days old, marketing email on, and no nurture email in the last 6.5 days. Each gets one of the versions, in turn.' },
  { key: 'weekly-digest', name: 'Weekly digest', kind: 'weekly_digest', schedule: 'Mondays, 9am ET', day: 1, hourUtc: 14,
    audience: 'Users with the digest on who had lookups or watchlist changes in the last 7 days. Each email is that user’s own week.' },
];

export const isNewsletterKey = (k: unknown): k is NewsletterKey => NEWSLETTERS.some((n) => n.key === k);
export const isPaused = (k: NewsletterKey) => PAUSED_EMAILS.has(k);

// The next time the schedule fires, as an ISO string.
export function nextRun(day: number, hourUtc: number, now = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hourUtc));
  let add = (day - d.getUTCDay() + 7) % 7;
  if (add === 0 && d.getTime() <= now.getTime()) add = 7;
  d.setUTCDate(d.getUTCDate() + add);
  return d.toISOString();
}

async function allUsers(svc: SupabaseClient): Promise<any[]> {
  const users: any[] = [];
  for (let page = 1; ; page += 1) {
    const { data, error } = await svc.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(error.message);
    const batch = data?.users || [];
    users.push(...batch);
    if (batch.length < 1000) return users;
  }
}

const firstNameOf = (meta: any) => String(meta?.full_name || meta?.name || '').trim().split(/\s+/)[0] || '';

// ---------------------------------------------------------------------------
// Weekly nurture: an upgrade email with the NEW20 code, in rotating versions.

export const NURTURE_PROMO = 'NEW20';
export const NURTURE_VERSIONS = 3;
const NURTURE_COOLDOWN_DAYS = 6.5;
export type NurtureRecipient = { email: string; firstName: string; weekIndex: number };

export function nurtureEmail(r: NurtureRecipient) {
  const upgradeUrl = `${getEmailSiteUrl()}/checkout/carrier?promoCode=${NURTURE_PROMO}`;
  return nurtureFreeUserTemplate({ firstName: r.firstName, promoCode: NURTURE_PROMO, upgradeUrl, recipientEmail: r.email, weekIndex: r.weekIndex });
}

export async function nurtureAudience(svc: SupabaseClient) {
  const users = await allUsers(svc);
  // Members of a paying team aren't on Pay as you go even though their own
  // metadata says so; they shouldn't get these emails.
  const { data: memberRows } = await svc.from('team_members').select('user_id, teams ( plan )');
  const teamPlanByUser = new Map<string, string>();
  for (const m of (memberRows || []) as any[]) {
    const t = Array.isArray(m.teams) ? m.teams[0] : m.teams;
    if (t?.plan) teamPlanByUser.set(m.user_id, t.plan);
  }
  const cooldownIso = new Date(Date.now() - NURTURE_COOLDOWN_DAYS * 86_400_000).toISOString();
  const minAgeIso = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const { data: logRows } = await svc.from('email_log').select('to_email, sent_at').eq('kind', 'nurture').order('sent_at', { ascending: false });
  const log = new Map<string, { count: number; lastAt: string | null }>();
  for (const r of (logRows || []) as any[]) {
    const key = String(r.to_email || '').toLowerCase();
    if (!key) continue;
    const e = log.get(key) || { count: 0, lastAt: null };
    e.count += 1;
    if (!e.lastAt || r.sent_at > e.lastAt) e.lastAt = r.sent_at;
    log.set(key, e);
  }

  const recipients: NurtureRecipient[] = [];
  const skipReasons: Record<string, number> = {};
  const skip = (why: string) => { skipReasons[why] = (skipReasons[why] || 0) + 1; };
  for (const u of users) {
    if (!u?.email) { skip('no-email'); continue; }
    const email = String(u.email).toLowerCase();
    const meta = u.user_metadata || {};
    const plan = teamPlanByUser.get(u.id) || enforcedPlanId(u);
    if (plan !== 'free') { skip('paid-plan'); continue; }
    if (!u.email_confirmed_at) { skip('email-not-confirmed'); continue; }
    if (u.created_at && u.created_at > minAgeIso) { skip('too-new'); continue; }
    if (meta.notify_fraud_trends === false) { skip('opted-out'); continue; }
    const l = log.get(email) || { count: 0, lastAt: null };
    if (l.lastAt && l.lastAt > cooldownIso) { skip('cooldown'); continue; }
    recipients.push({ email: u.email, firstName: firstNameOf(meta), weekIndex: l.count });
  }
  const byVersion = Array.from({ length: NURTURE_VERSIONS }, (_, v) => recipients.filter((r) => r.weekIndex % NURTURE_VERSIONS === v).length);
  return { recipients, byVersion, totalUsers: users.length, skipReasons };
}

export async function sendNurture(svc: SupabaseClient) {
  const a = await nurtureAudience(svc);
  let sent = 0, failed = 0;
  for (const r of a.recipients) {
    const tpl = nurtureEmail(r);
    try {
      await sendEmail({ to: r.email, subject: tpl.subject, html: tpl.html, kind: 'nurture' });
      sent += 1;
    } catch (err: any) {
      console.warn('[newsletters/nurture] send failed', { email: r.email, message: err?.message });
      failed += 1;
    }
  }
  return { sent, failed, attempted: a.recipients.length, totalUsers: a.totalUsers, skipReasons: a.skipReasons };
}

// ---------------------------------------------------------------------------
// Weekly digest: each user's own lookups and watchlist changes.

export type DigestItem = { to: string; name: string; stats: DigestStats };

export function digestEmail(item: DigestItem) {
  return weeklyDigestTemplate({ stats: item.stats, recipientEmail: item.to, recipientName: item.name, siteUrl: getEmailSiteUrl() });
}

export async function digestAudience(svc: SupabaseClient, opts: { skipQuiet?: boolean; ignoreAlreadySent?: boolean } = {}) {
  const skipQuiet = opts.skipQuiet !== false; // users with no activity get nothing
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const users = (await allUsers(svc)).filter((u: any) => u.email && (u.user_metadata || {}).notify_weekly_digest !== false);
  const already = opts.ignoreAlreadySent ? new Set<string>() : await recentlySentTo('weekly_digest', new Date(Date.now() - 5 * 86_400_000).toISOString());
  const items: DigestItem[] = [];
  let quiet = 0, alreadySent = 0;

  const build = async (u: any) => {
    const meta = (u.user_metadata || {}) as any;
    const to = (typeof meta.notification_email === 'string' && meta.notification_email.trim()) ? meta.notification_email.trim() : u.email;
    if (already.has(String(to).toLowerCase())) { alreadySent += 1; return; }
    const [{ data: lookups }, { count: watchTotal }, { count: watchChanged }] = await Promise.all([
      svc.from('lookups').select('id, name, mc, dot, score, verdict, created_at').eq('user_id', u.id).is('hidden_at', null).gte('created_at', since).order('score', { ascending: false }).limit(200),
      svc.from('watchlist').select('id', { count: 'exact', head: true }).eq('user_id', u.id),
      // Real changes only: the watchlist job stamps lastChangeAt when FMCSA's
      // record actually changed (last_checked moves every day for every row).
      svc.from('watchlist').select('id', { count: 'exact', head: true }).eq('user_id', u.id).gte('data->fmcsaWatch->>lastChangeAt', since),
    ]);
    const all = lookups || [];
    // One row per company, its highest score.
    const dedup = new Map<string, any>();
    for (const l of all) {
      const k = l.mc ? `mc:${l.mc}` : l.dot ? `dot:${l.dot}` : `name:${(l.name || '').toLowerCase()}`;
      const cur = dedup.get(k);
      if (!cur || (Number(l.score) || 0) > (Number(cur.score) || 0)) dedup.set(k, l);
    }
    const top = Array.from(dedup.values()).sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
    const stats: DigestStats = {
      lookups: all.length,
      highVerdictCount: all.filter((l: any) => l.verdict === 'high').length,
      cautionVerdictCount: all.filter((l: any) => l.verdict === 'medium').length,
      topRiskCarriers: top.slice(0, 5).map((l: any) => ({ name: l.name || 'Unknown', mc: l.mc, dot: l.dot, score: Number(l.score) || 0 })),
      watchlistTotal: watchTotal ?? 0,
      watchlistChanges: watchChanged ?? 0,
    };
    if (skipQuiet && stats.lookups === 0 && stats.watchlistChanges === 0) { quiet += 1; return; }
    items.push({ to, name: String(meta.full_name || meta.name || ''), stats });
  };
  for (let i = 0; i < users.length; i += 10) {
    await Promise.all(users.slice(i, i + 10).map((u) => build(u).catch((err: any) => {
      console.warn('[newsletters/digest] could not build digest', { user: u.email, message: err?.message });
    })));
  }
  items.sort((a, b) => b.stats.lookups - a.stats.lookups);
  return { items, quiet, alreadySent, totalUsers: users.length };
}

export async function sendDigest(svc: SupabaseClient, opts: { skipQuiet?: boolean } = {}) {
  const a = await digestAudience(svc, opts);
  const outbox: BatchEmail[] = a.items.map((it) => ({ to: it.to, ...digestEmail(it), kind: 'weekly_digest' as const }));
  const res = outbox.length ? await sendEmailBatch(outbox) : { sent: 0, failed: 0, errors: [] as string[] };
  if (res.errors.length) console.warn('[newsletters/digest] batch errors', res.errors.slice(0, 3));
  return { sent: res.sent, failed: res.failed, skipped: a.quiet, alreadySent: a.alreadySent, totalUsers: a.totalUsers };
}

// ---------------------------------------------------------------------------
// Fraud trends: Claude writes an issue from the week's news, then it goes to
// every subscribed contact. Writing and sending are separate so an admin can
// read the issue first and send exactly that one.

export async function writeFraudIssue(topic?: string): Promise<FraudArticle | null> {
  const t = topic || pickWeekTopic();
  const sources = await searchFraudNews(t, { maxResults: 10, freshness: 'pm' });
  return generateFraudArticle(t, sources);
}

export function fraudEmail(article: Pick<FraudArticle, 'title' | 'preview' | 'bodyHtml' | 'sources'>, to: string) {
  return fraudTrendsTemplate({ title: article.title, preview: article.preview, bodyHtml: article.bodyHtml, sources: article.sources, recipientEmail: to, siteUrl: getEmailSiteUrl() });
}

// Addresses (login or notification email) whose account turned the
// newsletter off.
async function newsletterOptOuts(svc: SupabaseClient | null): Promise<Set<string>> {
  const out = new Set<string>();
  if (!svc) return out;
  for (const u of await allUsers(svc)) {
    const meta: any = u.user_metadata || {};
    if (meta.notify_fraud_trends !== false) continue;
    if (u.email) out.add(u.email.toLowerCase());
    if (typeof meta.notification_email === 'string' && meta.notification_email.trim()) out.add(meta.notification_email.trim().toLowerCase());
  }
  return out;
}

export async function fraudAudience(svc: SupabaseClient | null) {
  const list = await listContacts(5000);
  if (!list.ok) throw new Error(list.error || 'Resend list failed');
  const optedOut = await newsletterOptOuts(svc);
  const already = await recentlySentTo('fraud_trends', new Date(Date.now() - 5 * 86_400_000).toISOString());
  const recipients: string[] = [];
  let skippedOptOut = 0, skippedAlreadySent = 0;
  for (const c of list.contacts) {
    const email = String(c.email || '').trim().toLowerCase();
    if (!email || c.unsubscribed) continue;
    if (optedOut.has(email)) { skippedOptOut += 1; continue; }
    if (already.has(email)) { skippedAlreadySent += 1; continue; }
    recipients.push(email);
  }
  return { recipients, skippedOptOut, skippedAlreadySent };
}

export async function sendFraudIssue(svc: SupabaseClient | null, article: Pick<FraudArticle, 'title' | 'preview' | 'bodyHtml' | 'sources'>) {
  const a = await fraudAudience(svc);
  const res = await sendEmailBatch(a.recipients.map((email) => ({ to: email, ...fraudEmail(article, email), kind: 'fraud_trends' as const })));
  if (res.errors.length) console.warn('[newsletters/fraud-trends] batch errors', res.errors.slice(0, 3));
  return { sent: res.sent, failed: res.failed, totalRecipients: a.recipients.length, skippedOptOut: a.skippedOptOut, skippedAlreadySent: a.skippedAlreadySent };
}

// An issue sent back from the admin page: checked before it goes out.
export function cleanArticle(x: any): Pick<FraudArticle, 'title' | 'preview' | 'bodyHtml' | 'sources'> | null {
  if (!x || typeof x !== 'object') return null;
  const title = typeof x.title === 'string' ? x.title.trim().slice(0, 200) : '';
  const preview = typeof x.preview === 'string' ? x.preview.trim().slice(0, 400) : '';
  const bodyHtml = typeof x.bodyHtml === 'string' ? x.bodyHtml : '';
  if (!title || !bodyHtml || bodyHtml.length > 100_000) return null;
  const sources = (Array.isArray(x.sources) ? x.sources : []).slice(0, 20)
    .filter((s: any) => s && typeof s.title === 'string' && typeof s.url === 'string' && /^https?:\/\//i.test(s.url))
    .map((s: any) => ({ title: s.title.slice(0, 300), url: s.url.slice(0, 2000) }));
  return { title, preview, bodyHtml, sources };
}
