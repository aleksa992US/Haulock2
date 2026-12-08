import { Resend } from 'resend';
import { createHmac } from 'crypto';
import { carrierAuthorityLabel, recommendationFor, roleNoun, type AuthorityFields } from './recommendation';

let cached: Resend | null = null;

export function getResendClient(): Resend | null {
  return getResend();
}

function getResend(): Resend | null {
  if (cached) return cached;
  const key = process.env.RESEND_API_KEY;
  if (!key) return null;
  cached = new Resend(key);
  return cached;
}

export function isResendConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY);
}

// Email links should ALWAYS point at production, even when the dev server
// fires off a real send (high-risk-alert, support reply, etc.). Without this
// override, dev sends end up with `http://localhost:3001` baked into every
// "Open report" button. Resolution order:
//   1. EMAIL_PUBLIC_URL  — explicit override (set this on dev/staging if
//                          you want emails to point at prod)
//   2. NEXT_PUBLIC_SITE_URL — only used if it's a real https:// URL
//   3. 'https://haulock.com' — fallback so we never serve a localhost link
export function getEmailSiteUrl(): string {
  const override = (process.env.EMAIL_PUBLIC_URL || '').trim();
  if (override && /^https?:\/\//i.test(override)) return override.replace(/\/+$/, '');
  const site = (process.env.NEXT_PUBLIC_SITE_URL || '').trim();
  if (site && /^https:\/\//i.test(site) && !/localhost|127\.0\.0\.1/.test(site)) {
    return site.replace(/\/+$/, '');
  }
  return 'https://haulock.com';
}

// HMAC-signed unsubscribe URL. We don't store per-recipient tokens — the
// signature alone proves "this URL came from us" so Gmail/Outlook clicks
// and human clicks both verify the same way.
//
// New links are signed with EMAIL_UNSUB_SECRET (falling back to
// RESEND_API_KEY). Links already in people's inboxes must keep working, so
// verification accepts any configured secret: EMAIL_UNSUB_SECRET,
// EMAIL_UNSUB_SECRET_PREVIOUS and RESEND_API_KEY. Without that, replacing
// the Resend key broke every unsubscribe link sent before it.
function unsubSecret(): string {
  return process.env.EMAIL_UNSUB_SECRET || process.env.RESEND_API_KEY || 'haulock-unsub-fallback';
}
function unsubVerifySecrets(): string[] {
  const configured = [process.env.EMAIL_UNSUB_SECRET, process.env.EMAIL_UNSUB_SECRET_PREVIOUS, process.env.RESEND_API_KEY]
    .filter((x): x is string => Boolean(x));
  // The built-in fallback is public (it's in the source), so it only counts
  // when nothing is configured.
  return configured.length ? Array.from(new Set(configured)) : ['haulock-unsub-fallback'];
}

function signUnsubscribe(email: string, secret: string): string {
  return createHmac('sha256', secret).update(email.trim().toLowerCase()).digest('hex').slice(0, 32);
}

export function buildUnsubscribeToken(email: string): string {
  return signUnsubscribe(email, unsubSecret());
}

export function verifyUnsubscribeToken(email: string, token: string): boolean {
  return unsubVerifySecrets().some((secret) => {
    const expected = signUnsubscribe(email, secret);
    if (token.length !== expected.length) return false;
    // Constant-time compare — both are 32-char hex.
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ token.charCodeAt(i);
    return diff === 0;
  });
}

export function unsubscribeUrl(email: string): string {
  const e = encodeURIComponent(email.trim().toLowerCase());
  const t = buildUnsubscribeToken(email);
  return `${getEmailSiteUrl()}/api/newsletter/unsubscribe?email=${e}&t=${t}`;
}

export type SendAttachment = { filename: string; content: Buffer | Uint8Array; contentType?: string };
export type SendArgs = {
  to: string | string[];
  subject: string;
  html: string;
  replyTo?: string;
  attachments?: SendAttachment[];
  // Extra headers, e.g. In-Reply-To / References to thread a reply.
  headers?: Record<string, string>;
  // `kind` tags the send so the admin newsletter dashboard can show counts
  // per type per recipient. Optional — old call sites stay legal.
  kind?: EmailKind;
};

// weekly_digest / fraud_trends let those jobs skip people who already got
// this week's issue (a re-run or retry used to send it again).
export type EmailKind = 'welcome' | 'high_risk_alert' | 'report_share' | 'newsletter' | 'weekly_digest' | 'fraud_trends' | 'team_invite' | 'support_received' | 'support_reply' | 'support_working' | 'support_solved' | 'abandoned_1h' | 'abandoned_7d' | 'nurture' | 'inbound_scan' | 'sale_bf' | 'sale_cm' | 'sale_cm_last' | 'sale_early' | 'watchlist_update' | 'safety_alert' | 'pricing_update' | 'payg_purchase' | 'other';

export type BatchEmail = { to: string; subject: string; html: string; kind?: EmailKind };

// Sends many single-recipient emails through Resend's batch API (100 per
// call, as the Sales tool does) and logs each to email_log. Bulk jobs sent
// one email at a time with a pause between, so a few hundred recipients
// took minutes and could hit the job's time limit halfway through.
export async function sendEmailBatch(items: BatchEmail[]): Promise<{ sent: number; failed: number; errors: string[] }> {
  const resend = getResend();
  if (!resend) throw new Error('RESEND_API_KEY is not set');
  const from = process.env.RESEND_FROM || 'Haulock <onboarding@resend.dev>';
  const { getServiceSupabase } = await import('@/lib/supabase/service');
  const svc = getServiceSupabase();
  let sent = 0;
  let failed = 0;
  const errors: string[] = [];
  for (let i = 0; i < items.length; i += 100) {
    const chunk = items.slice(i, i + 100);
    const payload = chunk.map((m) => {
      const unsub = unsubscribeUrl(m.to);
      return {
        from, to: m.to, subject: m.subject, html: m.html,
        headers: { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
      };
    });
    try {
      const { data, error } = await resend.batch.send(payload as any);
      if (error) throw new Error(error.message || 'Resend batch send failed');
      sent += chunk.length;
      const ids: any[] = (data as any)?.data || [];
      const sentAt = new Date().toISOString();
      if (svc) {
        const { error: logErr } = await svc.from('email_log').insert(chunk.map((m, j) => ({
          to_email: m.to.trim().toLowerCase(), subject: m.subject, kind: m.kind || 'other', resend_id: ids[j]?.id || null, sent_at: sentAt,
        })));
        if (logErr) console.warn('[email] email_log insert failed (non-fatal):', logErr.message);
      }
    } catch (err: any) {
      failed += chunk.length;
      errors.push(err?.message || 'send failed');
    }
    if (i + 100 < items.length) await new Promise((r) => setTimeout(r, 600));
  }
  return { sent, failed, errors };
}

// Lowercased addresses that got an email of this kind since `sinceIso`.
export async function recentlySentTo(kind: EmailKind, sinceIso: string): Promise<Set<string>> {
  const { getServiceSupabase } = await import('@/lib/supabase/service');
  const svc = getServiceSupabase();
  const out = new Set<string>();
  if (!svc) return out;
  for (let from = 0; ; from += 1000) {
    const { data, error } = await svc.from('email_log').select('id, to_email').eq('kind', kind).gte('sent_at', sinceIso).order('id').range(from, from + 999);
    if (error) throw new Error(error.message);
    for (const r of data || []) out.add(String(r.to_email).toLowerCase());
    if (!data || data.length < 1000) return out;
  }
}

export async function sendEmail({ to, subject, html, replyTo, attachments, headers: extraHeaders, kind }: SendArgs) {
  const resend = getResend();
  if (!resend) throw new Error('RESEND_API_KEY is not set');
  const from = process.env.RESEND_FROM || 'Haulock <onboarding@resend.dev>';
  const resendAttachments = attachments?.map((a) => ({
    filename: a.filename,
    content: Buffer.isBuffer(a.content) ? a.content : Buffer.from(a.content),
    contentType: a.contentType,
  }));

  // List-Unsubscribe + one-click compliance for Gmail/Outlook. We only set
  // these for single-recipient sends (the standard expects one URL per
  // recipient). Multi-recipient transactional sends are rare in this app
  // and we don't want a single token to opt out an unrelated person.
  const recipients = Array.isArray(to) ? to : [to];
  const headers: Record<string, string> = { ...(extraHeaders || {}) };
  if (recipients.length === 1) {
    const url = unsubscribeUrl(recipients[0]);
    headers['List-Unsubscribe'] = `<${url}>`;
    headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  }

  const { data, error } = await resend.emails.send({
    from, to, subject, html, replyTo,
    attachments: resendAttachments as any,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
  });
  if (error) throw new Error(error.message || 'Resend send failed');

  // Best-effort persistent log so the admin newsletter tab can show
  // "emails received per contact". Lazy-import the service client so
  // this file doesn't pull supabase in environments that don't need it.
  try {
    const recipients = Array.isArray(to) ? to : [to];
    const recipientsClean = recipients.map((r) => String(r).trim().toLowerCase()).filter(Boolean);
    if (recipientsClean.length > 0) {
      const { getServiceSupabase } = await import('@/lib/supabase/service');
      const svc = getServiceSupabase();
      if (svc) {
        const sentAt = new Date().toISOString();
        const rows = recipientsClean.map((email) => ({
          to_email: email,
          subject,
          kind: kind || 'other',
          resend_id: (data as any)?.id || null,
          sent_at: sentAt,
        }));
        await svc.from('email_log').insert(rows);
      }
    }
  } catch (err) {
    console.warn('[email] email_log insert failed (non-fatal):', err);
  }
  return data;
}

// ---------- Shared layout ----------

type LayoutArgs = {
  preview: string;
  body: string;
  // When set, renders a visible "Unsubscribe" link in the footer pointing
  // at the signed unsubscribe URL for this address. We pass the email
  // through (not the URL) so the layout can build a stable footer.
  unsubEmail?: string;
  // Replaces the "you have an account" footer line, e.g. for replies to
  // people who emailed us without an account.
  reason?: string;
};

function baseLayout({ preview, body, unsubEmail, reason }: LayoutArgs): string {
  const unsubBlock = unsubEmail
    ? `<br><a href="${unsubscribeUrl(unsubEmail)}" style="color:rgba(11,30,63,0.55);text-decoration:underline;">Unsubscribe</a>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
</head>
<body style="margin:0;padding:0;background:#F5F3EE;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#0B1E3F;">
<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;">${escapeHtml(preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#F5F3EE;">
  <tr><td align="center" style="padding:48px 16px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:#ffffff;border-radius:16px;border:1px solid rgba(11,30,63,0.08);overflow:hidden;">
      <tr><td style="padding:32px 40px 0;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td style="vertical-align:middle;">
              <div style="width:36px;height:36px;background:#0B1E3F;border-radius:8px;line-height:36px;text-align:center;">
                <span style="color:#FF6B35;font-weight:800;font-size:15px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">H</span>
              </div>
            </td>
            <td style="vertical-align:middle;padding-left:12px;">
              <span style="font-size:18px;font-weight:700;color:#0B1E3F;letter-spacing:-0.01em;">Haulock</span>
            </td>
          </tr>
        </table>
      </td></tr>
      <tr><td style="padding:28px 40px 40px;">${body}</td></tr>
    </table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;margin-top:24px;">
      <tr><td align="center" style="padding:16px 24px;font-size:12px;color:rgba(11,30,63,0.5);line-height:1.7;">
        Haulock · Built for carriers who&rsquo;ve been burned.<br>
        ${reason ?? `You&rsquo;re receiving this because you have an account at <a href="https://haulock.com" style="color:rgba(11,30,63,0.7);text-decoration:underline;">haulock.com</a>.`}${unsubBlock}
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;
}

function h1(text: string): string {
  return `<h1 style="margin:0 0 16px 0;font-size:28px;line-height:1.15;font-weight:600;letter-spacing:-0.01em;color:#0B1E3F;">${text}</h1>`;
}

function italicAccent(text: string): string {
  return `<span style="font-family:Georgia,'Times New Roman',serif;font-style:italic;color:#FF6B35;">${text}</span>`;
}

function p(text: string): string {
  return `<p style="margin:0 0 20px 0;font-size:16px;line-height:1.65;color:rgba(11,30,63,0.75);">${text}</p>`;
}

function button(href: string, label: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 28px 0;">
  <tr><td style="border-radius:999px;background:#0B1E3F;">
    <a href="${href}" style="display:inline-block;padding:14px 28px;color:#ffffff;text-decoration:none;font-size:15px;font-weight:500;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;border-radius:999px;">${label}</a>
  </td></tr>
</table>`;
}

function divider(): string {
  return `<div style="height:1px;background:rgba(11,30,63,0.08);margin:24px 0;"></div>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

// ---------- Templates: transactional from our app ----------

export function newsletterWelcomeTemplate({ email, siteUrl }: { email: string; siteUrl: string }): { subject: string; html: string } {
  const body = `
${h1(`You&rsquo;re on the list. Welcome to ${italicAccent('Haulock&rsquo;s')} fraud briefing.`)}
${p(`Every Thursday we&rsquo;ll send you a short read on what&rsquo;s happening in freight fraud right now: new identity tricks, the latest double-brokering patterns, rate con scams making the rounds, and what to watch for before you book.`)}
${p(`No fluff, no spam. One email a week. You can unsubscribe with one click any time.`)}
${button(siteUrl, 'Try Haulock free →')}
<div style="background:rgba(11,30,63,0.04);border-radius:12px;padding:20px;">
  <div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin-bottom:8px;">First briefing arrives</div>
  <div style="font-size:14px;line-height:1.6;color:rgba(11,30,63,0.8);">Next Thursday morning. Until then, you can verify any broker for free at <a href="${siteUrl}" style="color:#0B1E3F;text-decoration:underline;">haulock.com</a>.</div>
</div>`;
  return {
    subject: 'Welcome to the Haulock fraud briefing',
    html: baseLayout({ preview: 'Every Thursday: what fraud is hitting freight right now and what to watch for.', body, unsubEmail: email }),
  };
}

export function welcomeTemplate({ name, siteUrl, recipientEmail }: { name?: string; siteUrl: string; recipientEmail?: string }): { subject: string; html: string } {
  const greeting = name ? `Hi ${escapeHtml(name.split(' ')[0])},` : 'Welcome,';
  const body = `
${h1(`${greeting} welcome to ${italicAccent('Haulock')}.`)}
${p(`You can now verify any broker in seconds. We pull live FMCSA data — authority status, insurance, safety rating, address — and surface every red flag before you hook the trailer.`)}
${button(siteUrl, 'Verify your first broker →')}
<div style="background:rgba(11,30,63,0.04);border-radius:12px;padding:20px;">
  <div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin-bottom:8px;">Quick tip</div>
  <div style="font-size:14px;line-height:1.6;color:rgba(11,30,63,0.8);">Paste an MC number (e.g. <strong style="color:#0B1E3F;">MC-65250</strong>) or drop a rate con PDF. Results in ~2 seconds with a risk score and clear verdict.</div>
</div>`;
  return {
    subject: 'Welcome to Haulock',
    html: baseLayout({ preview: 'Verify any broker in seconds. Start with your first lookup.', body, unsubEmail: recipientEmail }),
  };
}

export type AlertReport = AuthorityFields & {
  name: string;
  mc?: string;
  dot?: string;
  score: number;
  verdict: string;
  flags?: { sev: string; title: string; desc: string }[];
};

export function highRiskAlertTemplate({ report, siteUrl }: { report: AlertReport; siteUrl: string }): { subject: string; html: string } {
  const idLine = [report.mc && `MC-${report.mc}`, report.dot && `DOT-${report.dot}`].filter(Boolean).join(' · ') || 'No ID';
  const topFlags = (report.flags || []).slice(0, 4);
  const flagsHtml = topFlags.length ? topFlags.map((f) => `
    <tr><td style="padding:10px 0;border-bottom:1px solid rgba(11,30,63,0.06);">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
        <tr>
          <td style="width:10px;vertical-align:top;padding-top:6px;"><div style="width:6px;height:6px;border-radius:50%;background:${f.sev === 'critical' ? '#DC2626' : f.sev === 'warning' ? '#F59E0B' : 'rgba(11,30,63,0.4)'};"></div></td>
          <td style="padding-left:10px;">
            <div style="font-size:14px;font-weight:600;color:#0B1E3F;margin-bottom:2px;">${escapeHtml(f.title)}</div>
            <div style="font-size:13px;color:rgba(11,30,63,0.6);line-height:1.5;">${escapeHtml(f.desc)}</div>
          </td>
        </tr>
      </table>
    </td></tr>`).join('') : '';
  // Role-aware: "broker" / "carrier" / "company" from its FMCSA authority.
  const noun = roleNoun(report);
  const rec = recommendationFor(report, 'high');
  const body = `
<div style="display:inline-block;padding:4px 10px;background:rgba(220,38,38,0.1);color:#DC2626;border-radius:999px;font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;margin-bottom:16px;">High risk</div>
${h1(`We flagged a ${noun} ${italicAccent('you just looked up.')}`)}
<div style="background:rgba(220,38,38,0.05);border:1px solid rgba(220,38,38,0.2);border-radius:12px;padding:20px;margin:0 0 24px 0;">
  <div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin-bottom:6px;">${noun.charAt(0).toUpperCase() + noun.slice(1)}</div>
  <div style="font-size:22px;font-weight:600;color:#0B1E3F;margin-bottom:4px;">${escapeHtml(report.name)}</div>
  <div style="font-size:13px;font-family:'SF Mono',Menlo,Consolas,monospace;color:rgba(11,30,63,0.55);margin-bottom:16px;">${escapeHtml(idLine)}</div>
  <div style="display:inline-block;padding:4px 10px;background:#DC2626;color:#ffffff;border-radius:6px;font-size:12px;font-weight:600;">Risk score ${report.score}/100</div>
</div>
${p(`<strong style="color:#0B1E3F;">${escapeHtml(rec.headline)}</strong> ${escapeHtml(rec.detail)}`)}
${topFlags.length ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:24px;">${flagsHtml}</table>` : ''}
${button(siteUrl, 'Open full report →')}
${divider()}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">
  <strong style="color:#0B1E3F;">Why we sent this:</strong> you just checked this ${noun} on Haulock and the result came back HIGH RISK. Manage notification preferences in <a href="${siteUrl}" style="color:#0B1E3F;text-decoration:underline;">Settings → Notifications</a>.
</div>`;
  return {
    subject: `HIGH RISK alert: ${report.name}`,
    html: baseLayout({ preview: `Haulock flagged ${report.name} as HIGH RISK — here is why.`, body }),
  };
}

// ---------- Report share (PDF attached) ----------

export type ShareReportArgs = {
  report: AlertReport & {
    address?: string;
    insuranceSummary?: string;
    safetyRating?: string;
    authorityStatus?: string;
    brokerAuthority?: string;
  };
  senderName?: string;
  senderEmail?: string;
  message?: string;
  siteUrl: string;
};

export function reportShareTemplate({ report, senderName, senderEmail, message, siteUrl }: ShareReportArgs): { subject: string; html: string } {
  const idLine = [report.mc && `MC-${report.mc}`, report.dot && `DOT-${report.dot}`].filter(Boolean).join(' · ') || 'No ID';
  const verdictLabel = report.verdict === 'high' ? 'HIGH RISK' : report.verdict === 'medium' ? 'CAUTION' : 'LOW RISK';
  const verdictColor = report.verdict === 'high' ? '#DC2626' : report.verdict === 'medium' ? '#F59E0B' : '#16A34A';
  const verdictBg = report.verdict === 'high' ? 'rgba(220,38,38,0.08)' : report.verdict === 'medium' ? 'rgba(245,158,11,0.10)' : 'rgba(22,163,74,0.10)';
  const recLine = recommendationFor(report, report.verdict).headline;
  const topFlags = (report.flags || []).slice(0, 4);
  const senderLabel = senderName ? `${escapeHtml(senderName)}${senderEmail ? ` (${escapeHtml(senderEmail)})` : ''}` : 'Someone';

  const messageBlock = message && message.trim() ? `
<div style="background:rgba(11,30,63,0.04);border-radius:12px;padding:18px 20px;margin:0 0 24px 0;">
  <div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin-bottom:8px;">Note from ${escapeHtml(senderName || 'sender')}</div>
  <div style="font-size:14px;line-height:1.6;color:#0B1E3F;white-space:pre-wrap;">${escapeHtml(message.trim())}</div>
</div>` : '';

  const flagsHtml = topFlags.length ? `
<div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin:0 0 10px 0;">Top red flags</div>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:24px;">
${topFlags.map((f) => `
  <tr><td style="padding:10px 0;border-bottom:1px solid rgba(11,30,63,0.06);">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
      <tr>
        <td style="width:10px;vertical-align:top;padding-top:6px;"><div style="width:6px;height:6px;border-radius:50%;background:${f.sev === 'critical' ? '#DC2626' : f.sev === 'warning' ? '#F59E0B' : 'rgba(11,30,63,0.4)'};"></div></td>
        <td style="padding-left:10px;">
          <div style="font-size:14px;font-weight:600;color:#0B1E3F;margin-bottom:2px;">${escapeHtml(f.title)}</div>
          <div style="font-size:13px;color:rgba(11,30,63,0.6);line-height:1.5;">${escapeHtml(f.desc)}</div>
        </td>
      </tr>
    </table>
  </td></tr>`).join('')}
</table>` : `<div style="font-size:14px;color:rgba(11,30,63,0.6);margin:0 0 24px 0;">No red flags detected on this lookup.</div>`;

  const detailRow = (label: string, value: string) => `
<tr>
  <td style="padding:10px 0;border-bottom:1px solid rgba(11,30,63,0.06);font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.10em;text-transform:uppercase;color:rgba(11,30,63,0.55);width:46%;">${escapeHtml(label)}</td>
  <td style="padding:10px 0;border-bottom:1px solid rgba(11,30,63,0.06);font-size:14px;font-weight:600;color:#0B1E3F;text-align:right;">${escapeHtml(value || '—')}</td>
</tr>`;

  const detailRows = [
    detailRow('Carrier authority', carrierAuthorityLabel(report)),
    detailRow('Broker authority', report.brokerAuthority || '—'),
    detailRow('Safety rating', report.safetyRating || 'Not rated'),
    detailRow('Insurance on file', report.insuranceSummary || '—'),
    detailRow('Address', report.address || '—'),
  ].join('');

  const body = `
<div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin-bottom:8px;">Shared by ${senderLabel}</div>
${h1(`Risk report: ${italicAccent(escapeHtml(report.name))}`)}
<div style="font-size:13px;font-family:'SF Mono',Menlo,Consolas,monospace;color:rgba(11,30,63,0.55);margin:0 0 24px 0;">${escapeHtml(idLine)}</div>

${messageBlock}

<div style="background:${verdictBg};border:1px solid ${verdictColor}33;border-radius:14px;padding:20px 22px;margin:0 0 24px 0;">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
    <tr>
      <td style="vertical-align:middle;">
        <div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin-bottom:4px;">Risk level</div>
        <div style="font-size:22px;font-weight:700;color:${verdictColor};line-height:1.1;">${verdictLabel}</div>
        <div style="font-size:14px;font-weight:600;color:#0B1E3F;margin-top:6px;">${recLine}</div>
      </td>
      <td style="vertical-align:middle;text-align:right;">
        <div style="display:inline-block;padding:14px 20px;background:#ffffff;border:2px solid ${verdictColor};border-radius:50%;min-width:30px;">
          <div style="font-size:24px;font-weight:700;color:#0B1E3F;line-height:1;">${report.score}</div>
          <div style="font-size:9px;color:rgba(11,30,63,0.55);font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.10em;">/ 100</div>
        </div>
      </td>
    </tr>
  </table>
</div>

<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:24px;">${detailRows}</table>

${flagsHtml}

<div style="background:rgba(255,107,53,0.08);border-radius:10px;padding:14px 18px;margin:0 0 24px 0;font-size:13px;color:#0B1E3F;">
  <strong style="color:#FF6B35;">PDF attached</strong> — full branded report with all checks (FMCSA, Google Places, web presence, domain, social media).
</div>

${button(siteUrl, 'Open in Haulock →')}

<div style="font-size:12px;color:rgba(11,30,63,0.5);line-height:1.6;">
  Pulled from FMCSA, Google Places, and our web/domain enrichment. Generated by Haulock.
</div>`;

  return {
    subject: `Haulock report · ${report.name} · ${verdictLabel}`,
    html: baseLayout({ preview: `${verdictLabel} — ${report.name} (${idLine})`, body }),
  };
}

// ---------- Supabase auth email templates ----------
// Paste these into Supabase dashboard → Auth → Email Templates.
// Supabase placeholders: {{ .ConfirmationURL }}  {{ .SiteURL }}  {{ .Token }}  {{ .Email }}

export const supabaseConfirmSignupTemplate = baseLayout({
  preview: 'Confirm your Haulock account to start verifying brokers.',
  body: `
${h1(`Confirm your ${italicAccent('Haulock')} account.`)}
${p(`Click the button below to verify your email address and activate your account. This link expires in 24 hours.`)}
${button('{{ .ConfirmationURL }}', 'Confirm my email →')}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">
  If the button doesn&rsquo;t work, copy and paste this link into your browser:<br>
  <a href="{{ .ConfirmationURL }}" style="color:#0B1E3F;word-break:break-all;">{{ .ConfirmationURL }}</a>
</div>
${divider()}
<div style="font-size:13px;color:rgba(11,30,63,0.5);line-height:1.6;">
  Didn&rsquo;t sign up for Haulock? You can safely ignore this email.
</div>`,
});

export const supabaseResetPasswordTemplate = baseLayout({
  preview: 'Reset your Haulock password.',
  body: `
${h1(`Reset your ${italicAccent('password')}.`)}
${p(`Click the button below to choose a new password for your Haulock account. This link expires in 1 hour.`)}
${button('{{ .ConfirmationURL }}', 'Reset password →')}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">
  If the button doesn&rsquo;t work, copy and paste this link into your browser:<br>
  <a href="{{ .ConfirmationURL }}" style="color:#0B1E3F;word-break:break-all;">{{ .ConfirmationURL }}</a>
</div>
${divider()}
<div style="font-size:13px;color:rgba(11,30,63,0.5);line-height:1.6;">
  Didn&rsquo;t request this? You can safely ignore this email — your password won&rsquo;t change unless you click the link above.
</div>`,
});

export const supabaseMagicLinkTemplate = baseLayout({
  preview: 'Your Haulock login link.',
  body: `
${h1(`Log in to ${italicAccent('Haulock')}.`)}
${p(`Click the button below to log in. This link expires in 1 hour and can be used only once.`)}
${button('{{ .ConfirmationURL }}', 'Log in to Haulock →')}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">
  If the button doesn&rsquo;t work, copy and paste this link into your browser:<br>
  <a href="{{ .ConfirmationURL }}" style="color:#0B1E3F;word-break:break-all;">{{ .ConfirmationURL }}</a>
</div>
${divider()}
<div style="font-size:13px;color:rgba(11,30,63,0.5);line-height:1.6;">
  Didn&rsquo;t try to log in? You can safely ignore this email.
</div>`,
});

export const supabaseChangeEmailTemplate = baseLayout({
  preview: 'Confirm your new email address for Haulock.',
  body: `
${h1(`Confirm your ${italicAccent('new email')}.`)}
${p(`You requested to change the email address on your Haulock account. Click below to confirm.`)}
${button('{{ .ConfirmationURL }}', 'Confirm new email →')}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">
  If the button doesn&rsquo;t work, copy and paste this link into your browser:<br>
  <a href="{{ .ConfirmationURL }}" style="color:#0B1E3F;word-break:break-all;">{{ .ConfirmationURL }}</a>
</div>
${divider()}
<div style="font-size:13px;color:rgba(11,30,63,0.5);line-height:1.6;">
  Didn&rsquo;t request this change? Reply to this email right away and we&rsquo;ll secure your account.
</div>`,
});

export function teamInviteTemplate({
  inviterName,
  teamName,
  planLabel,
  acceptUrl,
}: { inviterName?: string; teamName?: string | null; planLabel: string; acceptUrl: string }): { subject: string; html: string } {
  const inviter = inviterName ? escapeHtml(inviterName) : 'A teammate';
  const team = teamName ? escapeHtml(teamName) : 'their Haulock team';
  const subject = `${inviter} invited you to ${team} on Haulock`;
  const body = `
${h1(`${inviter} invited you to ${italicAccent(team)}.`)}
${p(`Join the team to verify brokers, share a watchlist, and access the team's <strong>${escapeHtml(planLabel)}</strong> plan together. Click below to accept the invite. The link expires in 14 days.`)}
${button(acceptUrl, 'Accept invite →')}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">
  If the button doesn&rsquo;t work, copy and paste this link into your browser:<br>
  <a href="${acceptUrl}" style="color:#0B1E3F;word-break:break-all;">${acceptUrl}</a>
</div>
${divider()}
<div style="font-size:13px;color:rgba(11,30,63,0.5);line-height:1.6;">
  Don&rsquo;t recognize this invite? You can safely ignore this email — no account will be created.
</div>`;
  return { subject, html: baseLayout({ preview: `${inviter} invited you to ${team} on Haulock.`, body }) };
}

// ---------- Support tickets ----------

// "We got your ticket" — fired immediately after the user opens a ticket.
// Company ownership code, sent to the email on the company's FMCSA filing
// (MCS-150). Names the Haulock account that asked, so a real owner notices
// a request they didn't make.
export function companyVerificationCodeTemplate(args: { code: string; companyName: string; idLabel: string; requestedBy: string; siteUrl: string }): { subject: string; html: string } {
  const body = `
${h1(`Your verification code: ${italicAccent(escapeHtml(args.code))}`)}
${p(`Someone signed in to Haulock as <strong style="color:#0B1E3F;">${escapeHtml(args.requestedBy)}</strong> asked to verify that they work for <strong style="color:#0B1E3F;">${escapeHtml(args.companyName)}</strong> (${escapeHtml(args.idLabel)}). We sent this code to the email on your company&rsquo;s FMCSA filing.`)}
<div style="background:#F5F3EE;border-radius:12px;padding:20px;margin:0 0 24px 0;text-align:center;">
  <div style="font-size:32px;font-weight:700;letter-spacing:0.3em;color:#0B1E3F;font-family:'SF Mono',Menlo,Consolas,monospace;">${escapeHtml(args.code)}</div>
  <div style="font-size:12px;color:rgba(11,30,63,0.55);margin-top:6px;">Expires in 30 minutes</div>
</div>
${p('Give this code only to someone at your company. Verifying lets them see how often your company is checked on Haulock (counts only, never who).')}
${divider()}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">Didn&rsquo;t expect this? Ignore it &mdash; nothing changes without the code. Questions: <a href="mailto:contact@haulock.com" style="color:#0B1E3F;text-decoration:underline;">contact@haulock.com</a>.</div>`;
  return {
    subject: `Haulock verification code for ${args.companyName}: ${args.code}`,
    html: baseLayout({ preview: `Code ${args.code} — requested by ${args.requestedBy}`, body, reason: `You&rsquo;re receiving this because this address is on ${escapeHtml(args.companyName)}&rsquo;s FMCSA filing.` }),
  };
}

export function supportReceivedTemplate(args: {
  subject: string;
  preview: string;
  recipientEmail: string;
  ticketUrl: string;
}): { subject: string; html: string } {
  const body = `
${h1(`We got your ticket: ${italicAccent(escapeHtml(args.subject))}`)}
${p(`Thanks for reaching out. We&rsquo;ve logged your ticket and someone from the team will look at it as soon as possible. We answer every ticket personally, usually within one business day.`)}
<div style="background:rgba(11,30,63,0.04);border-radius:12px;padding:18px 20px;margin:0 0 24px 0;">
  <div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin-bottom:8px;">Your message</div>
  <div style="font-size:14px;line-height:1.65;color:rgba(11,30,63,0.85);white-space:pre-wrap;">${escapeHtml(args.preview)}</div>
</div>
${button(args.ticketUrl, 'Open ticket →')}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">You&rsquo;ll get an email when we reply or change the status. You can also reply directly inside Haulock to add more info.</div>`;
  return {
    subject: `We got your ticket: ${args.subject}`,
    html: baseLayout({ preview: 'We got your ticket. We will get back to you shortly.', body, unsubEmail: args.recipientEmail }),
  };
}

// "Admin replied" — fired when an admin posts a reply on a ticket. Includes
// the reply body so the user sees the answer in their inbox.
export function supportAdminReplyTemplate(args: {
  subject: string;
  reply: string;
  recipientEmail: string;
  ticketUrl: string;
  statusFlipped: boolean; // true if this reply also flipped status to "working"
}): { subject: string; html: string } {
  const headline = args.statusFlipped
    ? `We&rsquo;re on your ticket: ${italicAccent(escapeHtml(args.subject))}`
    : `New reply on your ticket: ${italicAccent(escapeHtml(args.subject))}`;
  const body = `
${h1(headline)}
${p(args.statusFlipped ? `Someone from the team picked this up and just replied. The ticket is now in &ldquo;Working on it&rdquo;.` : `Someone from the team just replied to your ticket.`)}
<div style="background:rgba(11,30,63,0.04);border-radius:12px;padding:18px 20px;margin:0 0 24px 0;">
  <div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:#FF6B35;font-weight:600;margin-bottom:8px;">From Haulock support</div>
  <div style="font-size:15px;line-height:1.65;color:rgba(11,30,63,0.85);white-space:pre-wrap;">${escapeHtml(args.reply)}</div>
</div>
${button(args.ticketUrl, 'View thread & reply →')}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">Hit reply right here, or open the ticket on Haulock to keep the conversation going.</div>`;
  const subject = args.statusFlipped
    ? `Working on your ticket: ${args.subject}`
    : `Re: ${args.subject}`;
  return {
    subject,
    html: baseLayout({ preview: args.reply.slice(0, 140), body, unsubEmail: args.recipientEmail }),
  };
}

// "Working on it" — fired when the admin moves the status to working
// without (yet) posting a reply.
export function supportWorkingTemplate(args: {
  subject: string;
  recipientEmail: string;
  ticketUrl: string;
}): { subject: string; html: string } {
  const body = `
${h1(`We&rsquo;re working on your ticket: ${italicAccent(escapeHtml(args.subject))}`)}
${p(`Quick update. Someone from the Haulock team picked up your ticket and is looking into it now. We&rsquo;ll reply with what we find as soon as we have something useful.`)}
${button(args.ticketUrl, 'Open ticket →')}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">No action needed from you. We just wanted you to know it&rsquo;s in motion.</div>`;
  return {
    subject: `Working on it: ${args.subject}`,
    html: baseLayout({ preview: 'Your support ticket is in motion.', body, unsubEmail: args.recipientEmail }),
  };
}

// "Solved" — fired when the admin marks the ticket solved.
export function supportSolvedTemplate(args: {
  subject: string;
  recipientEmail: string;
  ticketUrl: string;
}): { subject: string; html: string } {
  const body = `
${h1(`Resolved: ${italicAccent(escapeHtml(args.subject))}`)}
${p(`We&rsquo;ve marked your ticket as solved. If anything is still off, just reply on the ticket and it will reopen automatically.`)}
${button(args.ticketUrl, 'Open ticket →')}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">Thanks for the heads-up that something needed attention. The more tickets we get, the better Haulock gets.</div>`;
  return {
    subject: `Resolved: ${args.subject}`,
    html: baseLayout({ preview: 'Your support ticket has been marked solved.', body, unsubEmail: args.recipientEmail }),
  };
}

export const supabaseInviteUserTemplate = baseLayout({
  preview: 'You were invited to Haulock.',
  body: `
${h1(`You&rsquo;re invited to ${italicAccent('Haulock')}.`)}
${p(`You&rsquo;ve been added to a Haulock team. Click below to set a password and get started verifying brokers.`)}
${button('{{ .ConfirmationURL }}', 'Accept invite →')}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">
  If the button doesn&rsquo;t work, copy and paste this link into your browser:<br>
  <a href="{{ .ConfirmationURL }}" style="color:#0B1E3F;word-break:break-all;">{{ .ConfirmationURL }}</a>
</div>`,
});

// ---------- Templates: scheduled emails ----------

// Weekly fraud-trends newsletter. The body comes pre-rendered from the
// AI generator (lib/news-research.ts) so this template just wraps it in
// the brand layout, adds a sources block, and a CTA.
export function fraudTrendsTemplate(args: {
  title: string;
  preview: string;
  bodyHtml: string;
  sources: { title: string; url: string }[];
  recipientEmail: string;
  siteUrl: string;
}): { subject: string; html: string } {
  const sourcesHtml = args.sources.length === 0 ? '' : `
${divider()}
<div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin-bottom:12px;">Sources</div>
<ul style="margin:0 0 24px 0;padding-left:18px;font-size:13px;line-height:1.6;color:rgba(11,30,63,0.7);">
  ${args.sources.slice(0, 5).map((s) => `<li style="margin-bottom:6px;"><a href="${escapeHtml(s.url)}" style="color:#0B1E3F;text-decoration:underline;">${escapeHtml(s.title)}</a></li>`).join('')}
</ul>`;
  const body = `
${h1(escapeHtml(args.title))}
${args.bodyHtml}
${button(args.siteUrl, 'Verify a broker on Haulock →')}
${sourcesHtml}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">You&rsquo;re getting this because you signed up for the weekly Haulock fraud briefing. One email a week. Unsubscribe with one click using the link below.</div>`;
  return {
    subject: args.title,
    html: baseLayout({ preview: args.preview, body, unsubEmail: args.recipientEmail }),
  };
}

// Watchlist update — sent when a watched company's FMCSA registry record
// changes: authority (per role), insurance, bond, out-of-service, safety
// rating, address, phone or name. The daily job re-reads only the FMCSA
// registry (no web, address or SMS checks), so the email lists exactly
// which fields changed and never says the overall risk went up or down.
export type WatchlistFieldChange = {
  field: string;     // e.g. 'brokerAuthority'
  label: string;     // e.g. 'Broker authority'
  from: string;      // display value before ('—' when it wasn't on record)
  to: string;        // display value now
  concern: boolean;  // a warning sign: authority lost, coverage dropped, OOS order, rating downgraded, identity details changed
};
export type WatchlistChange = {
  changes: WatchlistFieldChange[];
};
export function watchlistUpdateTemplate(args: {
  carrier: { name: string; mc?: string | null; dot?: string | null };
  change: WatchlistChange;
  recipientEmail: string;
  siteUrl: string;
  // The user's own company (daily monitoring), not someone they watch.
  own?: boolean;
}): { subject: string; html: string } {
  const idLine = [args.carrier.mc && `MC-${args.carrier.mc}`, args.carrier.dot && `DOT-${args.carrier.dot}`].filter(Boolean).join(' · ') || 'No ID';
  const changes = args.change.changes;
  const concerns = changes.filter((c) => c.concern);
  const badge = args.own
    ? { text: 'Your company · FMCSA record changed', color: '#DC2626', bg: 'rgba(220,38,38,0.08)' }
    : concerns.length > 0
      ? { text: `Watchlist · ${concerns.length} change${concerns.length === 1 ? '' : 's'} to review`, color: '#DC2626', bg: 'rgba(220,38,38,0.08)' }
      : { text: 'Watchlist · FMCSA record changed', color: '#0B1E3F', bg: 'rgba(11,30,63,0.06)' };
  const rows = changes.map((c) => `
    <tr>
      <td style="padding:10px 0;border-bottom:1px solid rgba(11,30,63,0.08);font-size:13px;color:rgba(11,30,63,0.6);vertical-align:top;width:38%;">${escapeHtml(c.label)}</td>
      <td style="padding:10px 0;border-bottom:1px solid rgba(11,30,63,0.08);font-size:14px;line-height:1.5;color:rgba(11,30,63,0.85);">
        ${escapeHtml(c.from || '—')} &rarr; <strong style="color:${c.concern ? '#DC2626' : '#0B1E3F'};">${escapeHtml(c.to || '—')}</strong>
      </td>
    </tr>`).join('');
  const summary = changes.length === 1
    ? `${changes[0].label}: ${changes[0].from || '—'} to ${changes[0].to || '—'}.`
    : `${changes.length} FMCSA fields changed: ${changes.slice(0, 3).map((c) => c.label.toLowerCase()).join(', ')}${changes.length > 3 ? ', and more' : ''}.`;
  const body = `
<div style="display:inline-block;padding:4px 10px;background:${badge.bg};color:${badge.color};border-radius:999px;font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;margin-bottom:16px;">${escapeHtml(badge.text)}</div>
${h1(args.own ? `Your FMCSA record ${italicAccent('just changed')}` : `FMCSA record changed for ${italicAccent(escapeHtml(args.carrier.name))}`)}
<div style="background:#F5F3EE;border-radius:12px;padding:20px;margin:0 0 24px 0;">
  <div style="font-size:13px;font-family:'SF Mono',Menlo,Consolas,monospace;color:rgba(11,30,63,0.55);margin-bottom:8px;">${escapeHtml(idLine)}</div>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">${rows}</table>
</div>
${args.own
  ? p('<strong style="color:#0B1E3F;">If you or your team didn&rsquo;t make this change, act now.</strong> Changes to a carrier&rsquo;s phone, email, address or officers are how identities get hijacked. Log in to your FMCSA portal, check your MCS-150, and call FMCSA if anything looks wrong.')
  : p('Our daily check compares the FMCSA registry record with the last one we saw. It doesn&rsquo;t re-run the web, address or safety checks, so your saved risk score hasn&rsquo;t been recalculated. Run a new scan for the full picture.')}
${args.own ? button(args.siteUrl + '/dashboard', 'Open your dashboard →') : button(args.siteUrl + '/watchlist', 'Open watchlist →')}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">Manage which watchlist updates you receive in <a href="${args.siteUrl}/settings" style="color:#0B1E3F;text-decoration:underline;">Settings &rarr; Notifications</a>.</div>`;
  return {
    subject: args.own
      ? `Your FMCSA record changed: ${changes.length === 1 ? changes[0].label.toLowerCase() : `${changes.length} fields`}`
      : `Watchlist: ${args.carrier.name}: ${changes.length === 1 ? `${changes[0].label.toLowerCase()} changed` : `${changes.length} FMCSA changes`}`,
    html: baseLayout({ preview: `${args.carrier.name}: ${summary}`, body, unsubEmail: args.recipientEmail }),
  };
}

// New roadside inspections / crashes on the user's own company (daily
// own-company monitoring, from FMCSA's inspection and crash files).
export type SafetyEventInspection = { date: string; state: string; location: string; levelLabel: string; violations: number; oos: number; driverOos: number; vehicleOos: number; postCrash: boolean; details?: { desc: string; oos: boolean }[] };
export type SafetyEventCrash = { date: string; state: string; city: string; location: string; fatalities: number; injuries: number; towAway: boolean };
export function safetyEventsTemplate(args: {
  carrier: { name: string; mc?: string | null; dot?: string | null };
  inspections: SafetyEventInspection[];
  crashes: SafetyEventCrash[];
  recipientEmail: string;
  siteUrl: string;
}): { subject: string; html: string } {
  const idLine = [args.carrier.mc && `MC-${args.carrier.mc}`, args.carrier.dot && `DOT-${args.carrier.dot}`].filter(Boolean).join(' · ') || 'No ID';
  const day = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const place = (loc: string, state: string) => [loc && loc.toUpperCase() !== state ? loc : '', state].filter(Boolean).join(', ') || 'Location not reported';
  const oosCount = args.inspections.filter((i) => i.oos > 0).length;
  const chip = (text: string, color: string, bg: string) => `<span style="display:inline-block;padding:2px 8px;background:${bg};color:${color};border-radius:999px;font-size:11px;font-weight:600;">${escapeHtml(text)}</span>`;
  const insRows = args.inspections.slice(0, 15).map((i) => {
    const result = i.oos > 0
      ? chip(`Out of service${i.driverOos && !i.vehicleOos ? ' · driver' : i.vehicleOos && !i.driverOos ? ' · vehicle' : ''}`, '#DC2626', 'rgba(220,38,38,0.1)')
      : i.violations > 0 ? chip(`${i.violations} violation${i.violations === 1 ? '' : 's'}`, '#B45309', 'rgba(245,158,11,0.15)') : chip('Clean', '#16A34A', 'rgba(22,163,74,0.1)');
    const details = (i.details || []).slice(0, 3).map((v) => `<div style="font-size:12px;color:rgba(11,30,63,0.65);margin-top:3px;">• ${escapeHtml(v.desc.slice(0, 120))}${v.oos ? ' <strong style="color:#DC2626;">(out of service)</strong>' : ''}</div>`).join('');
    return `
    <tr><td style="padding:10px 0;border-bottom:1px solid rgba(11,30,63,0.08);">
      <div style="font-size:14px;color:#0B1E3F;"><strong>${escapeHtml(day(i.date))}</strong> · ${escapeHtml(place(i.location, i.state))} ${result}</div>
      <div style="font-size:12px;color:rgba(11,30,63,0.55);margin-top:2px;">${escapeHtml(i.levelLabel)}${i.postCrash ? ' · after a crash' : ''}</div>${details}
    </td></tr>`;
  }).join('');
  const crashRows = args.crashes.slice(0, 10).map((c) => `
    <tr><td style="padding:10px 0;border-bottom:1px solid rgba(11,30,63,0.08);">
      <div style="font-size:14px;color:#0B1E3F;"><strong>${escapeHtml(day(c.date))}</strong> · ${escapeHtml(place(c.city || c.location, c.state))}
        ${c.fatalities ? chip(`${c.fatalities} fatal`, '#DC2626', 'rgba(220,38,38,0.1)') : ''}
        ${c.injuries ? chip(`${c.injuries} injur${c.injuries === 1 ? 'y' : 'ies'}`, '#B45309', 'rgba(245,158,11,0.15)') : ''}
        ${c.towAway ? chip('Tow-away', '#0B1E3F', 'rgba(11,30,63,0.06)') : ''}</div>
    </td></tr>`).join('');
  const parts = [
    args.inspections.length ? `${args.inspections.length} new inspection${args.inspections.length === 1 ? '' : 's'}` : '',
    args.crashes.length ? `${args.crashes.length} new crash${args.crashes.length === 1 ? '' : 'es'}` : '',
  ].filter(Boolean);
  const headline = parts.join(' and ');
  const urgent = oosCount > 0 || args.crashes.length > 0;
  const body = `
<div style="display:inline-block;padding:4px 10px;background:${urgent ? 'rgba(220,38,38,0.08)' : 'rgba(11,30,63,0.06)'};color:${urgent ? '#DC2626' : '#0B1E3F'};border-radius:999px;font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;margin-bottom:16px;">Your company · FMCSA safety record</div>
${h1(`${escapeHtml(headline.charAt(0).toUpperCase() + headline.slice(1))} on ${italicAccent('your record')}`)}
<div style="background:#F5F3EE;border-radius:12px;padding:20px;margin:0 0 24px 0;">
  <div style="font-size:13px;font-family:'SF Mono',Menlo,Consolas,monospace;color:rgba(11,30,63,0.55);margin-bottom:8px;">${escapeHtml(args.carrier.name)} · ${escapeHtml(idLine)}</div>
  ${insRows ? `<div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin:8px 0 4px;">Roadside inspections</div><table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">${insRows}</table>` : ''}
  ${crashRows ? `<div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin:16px 0 4px;">Crashes</div><table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">${crashRows}</table>` : ''}
</div>
${p(oosCount > 0
  ? 'Out-of-service results count most against your safety scores (CSA), and insurers look at them at renewal. If one looks wrong, you can challenge it through FMCSA&rsquo;s DataQs system.'
  : 'These now count toward your safety scores (CSA) for the next 24 months. If one looks wrong, you can challenge it through FMCSA&rsquo;s DataQs system.')}
${args.crashes.length ? p('FMCSA crash records don&rsquo;t say who was at fault. You can ask FMCSA to review a crash you didn&rsquo;t cause through DataQs.') : ''}
${button(args.siteUrl + '/dashboard', 'See your full record →')}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">Inspections reach FMCSA a few days after they happen. Manage these emails in <a href="${args.siteUrl}/settings" style="color:#0B1E3F;text-decoration:underline;">Settings &rarr; Notifications</a>.</div>`;
  return {
    subject: oosCount > 0
      ? `Out-of-service inspection on your DOT${parts.length > 1 || args.inspections.length > 1 ? ` (${headline})` : ''}`
      : `Your FMCSA safety record: ${headline}`,
    html: baseLayout({ preview: `${args.carrier.name}: ${headline}`, body, unsubEmail: args.recipientEmail }),
  };
}

// Weekly digest — Monday morning summary of the user's last 7 days.
export type DigestStats = {
  lookups: number;
  highVerdictCount: number;
  cautionVerdictCount: number;
  topRiskCarriers: { name: string; mc?: string | null; dot?: string | null; score: number }[];
  watchlistTotal: number;
  watchlistChanges: number;
};
export function weeklyDigestTemplate(args: {
  stats: DigestStats;
  recipientEmail: string;
  recipientName?: string;
  siteUrl: string;
}): { subject: string; html: string } {
  const greeting = args.recipientName ? `Hi ${escapeHtml(args.recipientName.split(' ')[0])},` : 'Hi,';
  const noActivity = args.stats.lookups === 0 && args.stats.watchlistChanges === 0;
  const topCarriersHtml = args.stats.topRiskCarriers.length === 0 ? '' : `
<div style="margin:0 0 24px 0;">
  <div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin-bottom:12px;">Highest-risk lookups this week</div>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
    ${args.stats.topRiskCarriers.slice(0, 5).map((c) => `
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid rgba(11,30,63,0.06);">
          <div style="font-size:14px;font-weight:600;color:#0B1E3F;">${escapeHtml(c.name)}</div>
          <div style="font-size:12px;font-family:'SF Mono',Menlo,Consolas,monospace;color:rgba(11,30,63,0.55);">${escapeHtml([c.mc && `MC-${c.mc}`, c.dot && `DOT-${c.dot}`].filter(Boolean).join(' · ') || 'No ID')}</div>
        </td>
        <td align="right" style="padding:10px 0;border-bottom:1px solid rgba(11,30,63,0.06);">
          <span style="display:inline-block;padding:4px 10px;background:${c.score >= 61 ? 'rgba(220,38,38,0.1)' : c.score >= 31 ? 'rgba(245,158,11,0.1)' : 'rgba(22,163,74,0.1)'};color:${c.score >= 61 ? '#DC2626' : c.score >= 31 ? '#F59E0B' : '#16A34A'};border-radius:6px;font-size:13px;font-weight:600;font-family:'SF Mono',Menlo,Consolas,monospace;">${c.score}</span>
        </td>
      </tr>
    `).join('')}
  </table>
</div>`;
  const body = noActivity ? `
${h1(`${greeting} quiet week on ${italicAccent('Haulock')}.`)}
${p(`You didn&rsquo;t run any lookups or watchlist refreshes in the last 7 days. No news is good news, but if you&rsquo;ve got a load to book this week, verify the broker first. It only takes a moment.`)}
${button(args.siteUrl, 'Verify a broker →')}
` : `
${h1(`${greeting} your week on ${italicAccent('Haulock')}.`)}
${p(`Here&rsquo;s a quick look at what happened in your account over the last 7 days.`)}
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 24px 0;">
  <tr>
    <td style="padding:14px;background:rgba(11,30,63,0.04);border-radius:12px;">
      <div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);">Lookups</div>
      <div style="font-size:24px;font-weight:600;color:#0B1E3F;margin-top:4px;">${args.stats.lookups}</div>
    </td>
    <td style="width:8px;"></td>
    <td style="padding:14px;background:rgba(220,38,38,0.06);border-radius:12px;">
      <div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(220,38,38,0.65);">High risk</div>
      <div style="font-size:24px;font-weight:600;color:#DC2626;margin-top:4px;">${args.stats.highVerdictCount}</div>
    </td>
    <td style="width:8px;"></td>
    <td style="padding:14px;background:rgba(245,158,11,0.08);border-radius:12px;">
      <div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(245,158,11,0.7);">Caution</div>
      <div style="font-size:24px;font-weight:600;color:#F59E0B;margin-top:4px;">${args.stats.cautionVerdictCount}</div>
    </td>
  </tr>
</table>
${topCarriersHtml}
${args.stats.watchlistTotal > 0 ? `<p style="margin:0 0 24px 0;font-size:15px;line-height:1.65;color:rgba(11,30,63,0.75);">You have <strong style="color:#0B1E3F;">${args.stats.watchlistTotal}</strong> ${args.stats.watchlistTotal === 1 ? 'broker' : 'brokers'} on your watchlist.${args.stats.watchlistChanges > 0 ? ` <strong style="color:#DC2626;">${args.stats.watchlistChanges}</strong> changed this week.` : ' No changes this week.'}</p>` : ''}
${button(args.siteUrl + '/dashboard', 'Open dashboard →')}
`;
  return {
    subject: noActivity ? 'Your quiet week on Haulock' : `Your week on Haulock: ${args.stats.lookups} lookups, ${args.stats.highVerdictCount} high risk`,
    html: baseLayout({ preview: 'Your weekly Haulock summary.', body, unsubEmail: args.recipientEmail }),
  };
}

// ---------- Abandoned cart recovery ----------

// Sent ~1 hour after a user starts checkout but never confirms payment.
// Friendly nudge + 20% off first month (NEW20). The promo code is wired
// to the existing checkout URL (`?promoCode=NEW20`) so the discount is
// already applied when they land back on the page.
export function abandonedCart1hTemplate(args: {
  planLabel: string;
  priceLabel: string;          // e.g. "$49/mo"
  recipientEmail: string;
  recipientName?: string;
  resumeUrl: string;           // checkout URL with promo applied
  promoCode: string;           // 'NEW20'
}): { subject: string; html: string } {
  const greeting = args.recipientName ? `Hi ${escapeHtml(args.recipientName.split(' ')[0])},` : 'Hi,';
  const body = `
${h1(`${greeting} you left ${italicAccent('Haulock ' + escapeHtml(args.planLabel))} in your cart.`)}
${p(`Looks like something pulled you away during checkout. We&rsquo;ve got your spot held — and to make it easier, here&rsquo;s <strong style="color:#FF6B35;">20% off your first month</strong>.`)}

<div style="background:linear-gradient(135deg,#0B1E3F 0%,rgba(11,30,63,0.92) 100%);border-radius:14px;padding:22px 24px;margin:0 0 24px 0;color:#ffffff;">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
    <tr>
      <td>
        <div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.14em;text-transform:uppercase;color:rgba(255,255,255,0.55);margin-bottom:6px;">Your code</div>
        <div style="font-size:26px;font-weight:700;letter-spacing:0.04em;color:#ffffff;">${escapeHtml(args.promoCode)}</div>
        <div style="font-size:13px;color:rgba(255,255,255,0.65);margin-top:6px;">20% off your first month of ${escapeHtml(args.planLabel)} (${escapeHtml(args.priceLabel)}). Renews at full price. One-time use.</div>
      </td>
    </tr>
  </table>
</div>

${button(args.resumeUrl, 'Finish checkout with 20% off →')}

${p(`The ride from "I&rsquo;ll deal with it later" to "I just got burned on a load" is short. Verifying brokers takes 2 seconds with Haulock — long before money or trailers move.`)}

<div style="background:rgba(11,30,63,0.04);border-radius:12px;padding:16px 18px;margin:0 0 24px 0;">
  <div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin-bottom:8px;">What you get</div>
  <ul style="margin:0;padding-left:18px;font-size:14px;line-height:1.7;color:rgba(11,30,63,0.85);">
    <li>Live FMCSA broker verification with risk scoring</li>
    <li>Rate-con PDF forensics check — flags fraud before you book</li>
    <li>Watchlist alerts when a broker&rsquo;s status changes</li>
    <li>Cancel anytime from Settings</li>
  </ul>
</div>

<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">Code expires in 7 days. Questions? Just reply to this email.</div>`;
  return {
    subject: `You left Haulock ${args.planLabel} behind — 20% off if you finish today`,
    html: baseLayout({ preview: `Use NEW20 for 20% off your first month of Haulock ${args.planLabel}.`, body, unsubEmail: args.recipientEmail }),
  };
}

// Sent ~7 days after the abandoned checkout if the user still hasn't
// completed. Last-chance reminder — same code, ending soon framing.
export function abandonedCart7dTemplate(args: {
  planLabel: string;
  priceLabel: string;
  recipientEmail: string;
  recipientName?: string;
  resumeUrl: string;
  promoCode: string;
}): { subject: string; html: string } {
  const greeting = args.recipientName ? `Hi ${escapeHtml(args.recipientName.split(' ')[0])},` : 'Hi,';
  const body = `
<div style="display:inline-block;padding:4px 10px;background:rgba(255,107,53,0.12);color:#FF6B35;border-radius:999px;font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;margin-bottom:16px;font-weight:600;">Last chance · code expires today</div>
${h1(`${greeting} your ${italicAccent('20% off')} is about to disappear.`)}
${p(`Quick one. We held the discount on your Haulock ${escapeHtml(args.planLabel)} cart for a week. After today the code <strong style="color:#0B1E3F;">${escapeHtml(args.promoCode)}</strong> goes away and the plan goes back to full price.`)}

<div style="background:linear-gradient(135deg,#FF6B35 0%,#FF8556 100%);border-radius:14px;padding:22px 24px;margin:0 0 24px 0;color:#ffffff;">
  <div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.14em;text-transform:uppercase;color:rgba(255,255,255,0.7);margin-bottom:6px;">Final reminder</div>
  <div style="font-size:24px;font-weight:700;color:#ffffff;line-height:1.2;">20% off your first month</div>
  <div style="font-size:14px;color:rgba(255,255,255,0.85);margin-top:8px;">Code <strong style="letter-spacing:0.04em;">${escapeHtml(args.promoCode)}</strong> · ${escapeHtml(args.planLabel)} (${escapeHtml(args.priceLabel)}) · expires today</div>
</div>

${button(args.resumeUrl, 'Lock in 20% off now →')}

${p(`The carriers who get burned by double-brokering and identity-fraud rate cons all say the same thing afterward: <em style="color:#0B1E3F;">"I should have just verified them first."</em> Haulock is the 2-second check that prevents the 6-month loss.`)}

<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;margin-top:8px;">Not the right fit? No worries — we won&rsquo;t bug you again.</div>`;
  return {
    subject: `Last day for 20% off Haulock ${args.planLabel}`,
    html: baseLayout({ preview: `Code ${args.promoCode} expires today — 20% off your first month.`, body, unsubEmail: args.recipientEmail }),
  };
}

// New affiliate application — sent to the operator inbox (marketing@) when
// someone fills out the public /affiliate form. Not a customer-facing email,
// so we skip the unsubscribe block.
export function affiliateApplicationTemplate(args: {
  name: string;
  email: string;
  audience?: string;
  audienceSize?: string;
  social?: string;
  message?: string;
  source?: string;
}): { subject: string; html: string } {
  const row = (label: string, value: string | undefined) => value
    ? `<div style="margin:0 0 14px 0;"><div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin-bottom:4px;">${escapeHtml(label)}</div><div style="font-size:15px;color:#0B1E3F;line-height:1.55;">${escapeHtml(value)}</div></div>`
    : '';
  const body = `
<div style="display:inline-block;padding:4px 10px;background:rgba(11,30,63,0.08);color:#0B1E3F;border-radius:999px;font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;margin-bottom:16px;">New affiliate application</div>
${h1(`${italicAccent(escapeHtml(args.name))} wants to promote Haulock.`)}
<div style="background:rgba(11,30,63,0.04);border-radius:12px;padding:20px 22px;margin:0 0 24px 0;">
  ${row('Name', args.name)}
  ${row('Email', args.email)}
  ${row('Audience', args.audience)}
  ${row('Audience size', args.audienceSize)}
  ${row('Social media profiles', args.social)}
  ${row('How they heard about us', args.source)}
  ${row('How they plan to promote', args.message)}
</div>
${p('Reply directly to this email to reach the applicant. To approve them, create a Stripe promotion code (or pick an existing one), then go to Admin → Users, find their account, and click <strong>Make affiliate</strong> to attach the code and set their commission.')}
${divider()}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">Internal notification · sent automatically by the Haulock affiliate form.</div>`;
  return {
    subject: `Affiliate application: ${args.name}`,
    html: baseLayout({ preview: `${args.name} (${args.email}) wants to promote Haulock.`, body }),
  };
}

// Pay-as-you-go nurture sequence (plan id 'free') — sent weekly to users who
// haven't unsubscribed. Three rotating angles keep the inbox from feeling
// like a copy/paste loop: value-prop, proof-led, and limited-time-pitch.
// Always carries the same NEW20 promo code so a single affiliate code
// powers the redemption tracking.
export function nurtureFreeUserTemplate(args: {
  firstName: string;
  promoCode: string;       // 'NEW20'
  upgradeUrl: string;      // /pricing or /checkout/carrier?promoCode=NEW20
  recipientEmail: string;
  weekIndex: number;       // 0,1,2,3,... — drives the angle rotation
}): { subject: string; html: string } {
  const greeting = args.firstName ? `${args.firstName}, ` : '';
  const angles = [
    {
      subject: `${args.firstName ? `${args.firstName}, ` : ''}check every load, not just some. ${args.promoCode} unlocks unlimited.`,
      preview: `Carrier plan + your unlimited lookups for 20% off the first month.`,
      pill: 'You\'re on Pay as you go',
      pillBg: 'rgba(11,30,63,0.08)', pillColor: '#0B1E3F',
      headline: `${greeting}paying per check adds up when ${italicAccent('one bad load')} costs $4,200.`,
      body: [
        'We built Haulock for the moment you&rsquo;re staring at a rate con and your gut says <em style="color:#0B1E3F;">something\'s off</em>. On Pay as you go, a PDF forensics check is $2.99 and a full load is $4.99 — fine now and then, not for the operator who books five loads a day.',
        'Carrier plan unlocks <strong>unlimited lookups and PDF forensics, the load planner, and 25 watchlist slots</strong> for $49/month. With <strong>'+ args.promoCode +'</strong> it&rsquo;s $39.20 the first month.',
      ],
    },
    {
      subject: `Real fraud caught last week. Want unlimited Haulock for ${20}% off?`,
      preview: `One real story from a Carrier-plan user this week.`,
      pill: 'From the front lines',
      pillBg: 'rgba(220,38,38,0.1)', pillColor: '#DC2626',
      headline: `${greeting}a Haulock user dodged a $${italicAccent('5,400')} double-broker last week.`,
      body: [
        'Real story: a carrier ran a broker through Haulock before tendering a rate. Surety bond cancelled three weeks ago, FMCSA address was a UPS Store, and two trade-press hits flagged the same operator under a different MC last year. Three signals, scanned in 2 seconds, and they walked away from a load they would have eaten.',
        'You&rsquo;re on Pay as you go, paying per check. Carrier plan is unlimited. <strong>'+ args.promoCode +'</strong> takes 20% off your first month — and the kind of catch above is exactly what you start running into when verification stops being rationed.',
      ],
    },
    {
      subject: `${args.promoCode} won't sit forever. 20% off Haulock Carrier.`,
      preview: `Friendly reminder — your discount code is still active.`,
      pill: 'Last call',
      pillBg: 'rgba(255,107,53,0.12)', pillColor: '#FF6B35',
      headline: `${greeting}your code ${italicAccent(args.promoCode)} is still active.`,
      body: [
        'Quick one. We held <strong>'+ args.promoCode +'</strong> on your account for whenever you wanted to upgrade — 20% off your first month of Haulock Carrier, no card surprises.',
        'If freight fraud isn&rsquo;t hitting you right now, ignore this. If it is — and you keep getting <em style="color:#0B1E3F;">that feeling</em> when a rate con lands — Carrier plan covers unlimited verifications, the PDF analyzer, and the watchlist that emails you the moment something on a broker changes.',
      ],
    },
  ];
  const angle = angles[args.weekIndex % angles.length];

  const body = `
<div style="display:inline-block;padding:4px 10px;background:${angle.pillBg};color:${angle.pillColor};border-radius:999px;font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;margin-bottom:16px;">${escapeHtml(angle.pill)}</div>
${h1(angle.headline)}
${angle.body.map((para) => p(para)).join('\n')}

<div style="background:linear-gradient(135deg,#FF6B35 0%,#FF8556 100%);border-radius:14px;padding:22px 24px;margin:6px 0 24px 0;color:#ffffff;">
  <div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.14em;text-transform:uppercase;color:rgba(255,255,255,0.7);margin-bottom:6px;">Your code</div>
  <div style="font-size:24px;font-weight:700;color:#ffffff;line-height:1.2;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.04em;">${escapeHtml(args.promoCode)}</div>
  <div style="font-size:14px;color:rgba(255,255,255,0.85);margin-top:6px;">20% off your first month &middot; applied automatically at checkout</div>
</div>

${button(args.upgradeUrl, `Upgrade with ${args.promoCode} →`)}
${divider()}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">Don&rsquo;t need this right now? No worries — toggle weekly nudges off in <a href="${args.upgradeUrl.replace(/\/pricing.*|\/checkout.*/, '')}/settings" style="color:#0B1E3F;text-decoration:underline;">Settings &rarr; Notifications</a> or unsubscribe below.</div>`;

  return {
    subject: angle.subject,
    html: baseLayout({ preview: angle.preview, body, unsubEmail: args.recipientEmail }),
  };
}

// Black Friday / Cyber Monday emails (lib/promo.ts SALE_EMAILS), sent by
// /api/cron/sale-emails to opted-in Free users. The code applies at checkout
// by itself, so the button goes straight there.
export function saleEmailTemplate(args: {
  stage: 'bf-launch' | 'cm-launch' | 'cm-last';
  firstName?: string;
  recipientEmail: string;
  siteUrl: string;
}): { subject: string; html: string } {
  const site = args.siteUrl.replace(/\/$/, '');
  const hi = args.firstName ? `${escapeHtml(args.firstName)}, ` : '';
  const mono = "font-family:'SF Mono',Menlo,Consolas,monospace;";
  const pill = (text: string) => `<div style="display:inline-block;padding:4px 10px;background:#FF6B35;color:#ffffff;border-radius:999px;font-size:11px;${mono}letter-spacing:0.14em;text-transform:uppercase;margin-bottom:16px;">${text}</div>`;
  const offer = (big: string, small: string) => `
<div style="background:#0B1E3F;border-radius:14px;padding:22px 24px;margin:6px 0 24px 0;color:#ffffff;">
  <div style="font-size:11px;${mono}letter-spacing:0.14em;text-transform:uppercase;color:rgba(255,255,255,0.6);margin-bottom:6px;">Carrier plan</div>
  <div style="font-size:26px;font-weight:700;color:#ffffff;line-height:1.2;">${big}</div>
  <div style="font-size:14px;color:rgba(255,255,255,0.8);margin-top:6px;">${small}</div>
</div>`;
  const s = {
    'bf-launch': {
      subject: 'Black Friday: 40% off Haulock for 3 months',
      preview: 'Carrier is $29.40/mo instead of $49 until Sunday. No code needed.',
      body: `${pill('Black Friday')}
${h1(`${hi}peak season is ${italicAccent('peak fraud')}.`)}
${p('Double-brokers and fake carriers work hardest in the busiest freight weeks of the year. One bad load costs more than a year of Haulock.')}
${p('This weekend only: <strong>40% off your first 3 months</strong> of any paid plan. Unlimited broker and carrier checks, PDF forensics checks and full rate con checks.')}
${offer('$29.40/mo <span style="font-size:16px;font-weight:400;color:rgba(255,255,255,0.55);text-decoration:line-through;">$49</span>', 'for your first 3 months &middot; no code needed &middot; ends Sunday at midnight ET')}
${button(`${site}/checkout/carrier`, 'Claim 40% off →')}`,
    },
    'cm-launch': {
      subject: 'Cyber Monday: a year of Haulock for the price of 6 months',
      preview: 'Carrier annual is $245 instead of $490. Ends tonight.',
      body: `${pill('Cyber Monday')}
${h1(`${hi}a full year for ${italicAccent('half price')}.`)}
${p('Last day: <strong>50% off any annual plan.</strong> That&rsquo;s twelve months of unlimited broker and carrier checks for the price of six.')}
${p('A single unpaid load is $1,500 or more. A year of Haulock Carrier is now $245.')}
${offer('$245/yr <span style="font-size:16px;font-weight:400;color:rgba(255,255,255,0.55);text-decoration:line-through;">$490</span>', 'your first year &middot; no code needed &middot; ends tonight at midnight ET')}
${button(`${site}/checkout/carrier?billing=annual`, 'Get the year for $245 →')}`,
    },
    'cm-last': {
      subject: 'Last hours: $245 for a whole year of Haulock',
      preview: 'Cyber Monday ends at midnight ET.',
      body: `${pill('Ends at midnight')}
${h1(`${hi}last few hours of ${italicAccent('Cyber Monday')}.`)}
${p('50% off any annual plan ends at midnight ET tonight. After that, Carrier annual goes back to $490.')}
${offer('$245/yr <span style="font-size:16px;font-weight:400;color:rgba(255,255,255,0.55);text-decoration:line-through;">$490</span>', 'your first year &middot; no code needed')}
${button(`${site}/checkout/carrier?billing=annual`, 'Get the year for $245 →')}`,
    },
  }[args.stage];
  return { subject: s.subject, html: baseLayout({ preview: s.preview, body: s.body, unsubEmail: args.recipientEmail }) };
}

// Pay as you go purchase confirmation (lib/pdf-credits.ts grantPurchase).
// Sent once per Stripe Checkout Session, when its credits are added.
export function paygPurchaseEmailTemplate(args: {
  firstName?: string; recipientEmail: string; siteUrl: string;
  product?: 'pdf' | 'load';
  quantity: number; amountCents: number | null; editChecks: number; companyChecks: number; rateConChecks?: number; loadPlans?: number;
}): { subject: string; html: string } {
  const site = args.siteUrl.replace(/\/$/, '');
  const mono = "font-family:'SF Mono',Menlo,Consolas,monospace;";
  const hi = args.firstName ? `${escapeHtml(args.firstName)}, ` : '';
  const n = args.quantity;
  const s = (k: number) => (k === 1 ? '' : 's');
  const paid = args.amountCents != null ? `$${(args.amountCents / 100).toFixed(2)}` : '';
  const isLoad = args.product === 'load';
  const what = (k: number) => (isLoad ? `${k} full load${s(k)}` : `${k} PDF forensics check${s(k)}`);
  const line = (label: string, value: string) => `
<tr>
  <td style="padding:10px 0;border-top:1px solid rgba(255,255,255,0.12);font-size:15px;color:rgba(255,255,255,0.75);">${label}</td>
  <td style="padding:10px 0;border-top:1px solid rgba(255,255,255,0.12);font-size:15px;color:#ffffff;font-weight:700;text-align:right;">${value}</td>
</tr>`;
  const body = `
<div style="display:inline-block;padding:4px 10px;background:rgba(22,163,74,0.1);color:#16A34A;border-radius:999px;font-size:11px;${mono}letter-spacing:0.12em;text-transform:uppercase;margin-bottom:16px;">Payment received</div>
${h1(`${hi}your ${italicAccent(what(n))} ${n === 1 ? 'is' : 'are'} ready.`)}
${p(isLoad
    ? `Thanks for your purchase. Every full load includes 1 broker / carrier lookup, 1 PDF forensics check, 1 full rate con check and 1 load plan. We added ${n} of each to your account.`
    : `Thanks for your purchase. Every PDF forensics check includes 1 broker / carrier lookup. We added ${n} of each to your account.`)}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 24px 0;background:#0B1E3F;border-radius:14px;border-collapse:separate;">
  <tr><td style="padding:20px 24px 12px;">
    <div style="font-size:11px;${mono}letter-spacing:0.14em;text-transform:uppercase;color:rgba(255,255,255,0.6);margin-bottom:6px;">Your purchase</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      ${line('Added', what(n))}
      ${paid ? line('Paid', paid) : ''}
      ${line('Lookups left', String(args.companyChecks))}
      ${line('PDF forensics checks left', String(args.editChecks))}
      ${isLoad || (args.rateConChecks ?? 0) > 0 ? line('Full rate con checks left', String(args.rateConChecks ?? 0)) : ''}
      ${isLoad || (args.loadPlans ?? 0) > 0 ? line('Load plans left', String(args.loadPlans ?? 0)) : ''}
    </table>
    <div style="font-size:13px;color:rgba(255,255,255,0.7);padding:10px 0 4px;">Credits never expire.</div>
  </td></tr>
</table>
${button(`${site}/verify`, 'Check a rate con &rarr;')}
${divider()}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">You can see your purchases and credits any time in <a href="${site}/plan" style="color:#0B1E3F;text-decoration:underline;">Plan &amp; billing</a>. Questions about this payment? Write to <a href="mailto:contact@haulock.com" style="color:#0B1E3F;text-decoration:underline;">contact@haulock.com</a>.</div>`;
  return {
    subject: `Your ${what(n)} ${n === 1 ? 'is' : 'are'} ready`,
    html: baseLayout({ preview: `${what(n)} added${paid ? ` · ${paid} paid` : ''}${isLoad ? ': lookup, PDF forensics, full rate con check and load plan for each' : ', each with a broker lookup'}. Credits never expire.`, body, unsubEmail: args.recipientEmail }),
  };
}

// Notice to existing Free accounts: the plan is now Pay as you go
// (lib/pdf-credits.ts). Sent once, by hand, by /api/cron/pricing-email.
export function pricingUpdateEmailTemplate(args: { firstName?: string; recipientEmail: string; siteUrl: string }): { subject: string; html: string } {
  const site = args.siteUrl.replace(/\/$/, '');
  const mono = "font-family:'SF Mono',Menlo,Consolas,monospace;";
  const hi = args.firstName ? `${escapeHtml(args.firstName)}, ` : '';
  const row = (n: string, price: string) => `
<tr>
  <td style="padding:12px 0;border-top:1px solid rgba(255,255,255,0.12);font-size:16px;color:#ffffff;">${n}</td>
  <td style="padding:12px 0;border-top:1px solid rgba(255,255,255,0.12);font-size:16px;color:#ffffff;font-weight:700;text-align:right;">${price} <span style="font-size:12px;${mono}font-weight:400;color:rgba(255,255,255,0.55);">each</span></td>
</tr>`;
  const li = (html: string) => `<li style="margin:0 0 10px 0;">${html}</li>`;
  const body = `
<div style="display:inline-block;padding:4px 10px;background:rgba(11,30,63,0.06);color:#0B1E3F;border-radius:999px;font-size:11px;${mono}letter-spacing:0.12em;text-transform:uppercase;margin-bottom:16px;">Plan update</div>
${h1(`${hi}your Free plan is now ${italicAccent('Pay as you go')}.`)}
${p('Starting today, the Free plan no longer includes monthly lookups or PDF forensics checks. There is still no subscription and no monthly charge: you pay only for the checks you run.')}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 24px 0;background:#0B1E3F;border-radius:14px;border-collapse:separate;">
  <tr><td style="padding:22px 24px 10px;">
    <div style="font-size:11px;${mono}letter-spacing:0.14em;text-transform:uppercase;color:rgba(255,255,255,0.6);margin-bottom:6px;">PDF forensics checks</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      ${row('1 to 4 checks', '$2.99')}
      ${row('5 to 9 checks', '$2.60')}
      ${row('10 or more', '$2.30')}
    </table>
    <div style="font-size:14px;color:#ffffff;padding:12px 0 4px;"><strong>Every PDF forensics check includes 1 broker / carrier lookup.</strong></div>
    <div style="font-size:13px;color:rgba(255,255,255,0.7);padding:0 0 10px;">Buy as many as you need. Credits never expire.</div>
  </td></tr>
</table>
<div style="margin:0 0 8px 0;font-size:11px;${mono}letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);">What changes for you</div>
<ul style="margin:0 0 22px 0;padding-left:20px;font-size:15px;line-height:1.6;color:rgba(11,30,63,0.8);">
  ${li('<strong style="color:#0B1E3F;">Broker / carrier lookups:</strong> no longer 3 free a month. You get 1 with every PDF forensics check you buy.')}
  ${li('<strong style="color:#0B1E3F;">Load planner:</strong> now on paid plans.')}
  ${li('<strong style="color:#DC2626;">Watchlist:</strong> now on paid plans. Companies on your watchlist are <strong style="color:#0B1E3F;">no longer checked</strong>, and you won&rsquo;t get an email if their authority or insurance changes. If you rely on those alerts, upgrade or check those companies yourself before you book.')}
  ${li('<strong style="color:#0B1E3F;">Your lookup history</strong> stays in your account.')}
</ul>
${p('If you check loads every week, <strong>Carrier is $49 a month</strong>: unlimited lookups and PDF forensics, the load planner, a 25-company watchlist and 15 full rate con checks a month.')}
${button(`${site}/verify`, 'Buy PDF forensics &rarr;')}
<div style="margin:-8px 0 8px 0;font-size:14px;"><a href="${site}/pricing" style="color:#0B1E3F;text-decoration:underline;">Compare plans</a></div>
${divider()}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">Questions about this change? Write to <a href="mailto:contact@haulock.com" style="color:#0B1E3F;text-decoration:underline;">contact@haulock.com</a>.</div>`;
  return {
    subject: 'Your Haulock Free plan is now Pay as you go',
    html: baseLayout({ preview: 'No more monthly free checks. PDF forensics checks are $2.99 and each includes a broker lookup. Your watchlist is now on paid plans.', body, unsubEmail: args.recipientEmail }),
  };
}

// Early-start sale email: both offers (lib/promo.ts) plus the two newest
// checks, with the What's New screenshots (public/email/whats-new/). Sent once,
// by /api/cron/sale-emails on its schedule in lib/promo.ts (kind 'sale_early').
export function saleEarlyEmailTemplate(args: {
  firstName?: string;
  recipientEmail: string;
  siteUrl: string;
}): { subject: string; html: string } {
  const site = args.siteUrl.replace(/\/$/, '');
  const mono = "font-family:'SF Mono',Menlo,Consolas,monospace;";
  const hi = args.firstName ? `${escapeHtml(args.firstName)}, ` : '';
  const strike = (t: string) => `<span style="font-size:16px;font-weight:400;color:rgba(255,255,255,0.55);text-decoration:line-through;">${t}</span>`;
  const offer = (o: { label: string; big: string; deal: string; price: string; ends: string; href: string; cta: string }) => `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 14px 0;background:#0B1E3F;border-radius:14px;border-collapse:separate;">
  <tr><td style="padding:22px 24px;color:#ffffff;">
    <div style="font-size:11px;${mono}letter-spacing:0.14em;text-transform:uppercase;color:rgba(255,255,255,0.6);">${o.label}</div>
    <div style="margin-top:6px;font-size:32px;font-weight:700;line-height:1.1;color:#FF6B35;">${o.big}</div>
    <div style="margin-top:4px;font-size:15px;color:rgba(255,255,255,0.85);">${o.deal}</div>
    <div style="margin-top:12px;font-size:20px;font-weight:700;color:#ffffff;">${o.price}</div>
    <div style="margin-top:4px;font-size:11px;${mono}letter-spacing:0.12em;text-transform:uppercase;color:rgba(255,255,255,0.55);">${o.ends}</div>
    <a href="${o.href}" style="display:inline-block;margin-top:16px;padding:11px 20px;background:#ffffff;color:#0B1E3F;border-radius:999px;font-size:14px;font-weight:600;text-decoration:none;">${o.cta}</a>
  </td></tr>
</table>`;
  const check = (t: string) => `
<tr><td width="26" valign="top" style="padding:5px 0;font-size:16px;line-height:1.5;color:#16A34A;font-weight:700;">&#10003;</td><td style="padding:5px 0;font-size:16px;line-height:1.5;color:#0B1E3F;">${t}</td></tr>`;
  const feature = (f: { n: string; img: string; alt: string; kicker: string; title: string; text: string; checks: string[]; why: string; href: string; cta: string }) => `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 28px 0;background:#ffffff;border:2px solid #0B1E3F;border-radius:18px;border-collapse:separate;overflow:hidden;">
  <tr><td style="padding:16px 22px;background:#0B1E3F;">
    <span style="display:inline-block;padding:4px 10px;background:#FF6B35;color:#ffffff;border-radius:999px;font-size:12px;${mono}letter-spacing:0.14em;text-transform:uppercase;font-weight:700;">New</span>
    <span style="margin-left:10px;font-size:14px;${mono}letter-spacing:0.12em;text-transform:uppercase;color:#ffffff;font-weight:700;">${f.n} &middot; ${f.kicker}</span>
  </td></tr>
  <tr><td style="background:#F5F3EE;font-size:0;line-height:0;"><img src="${site}/email/whats-new/${f.img}.jpg" width="478" alt="${escapeHtml(f.alt)}" style="display:block;width:100%;max-width:478px;height:auto;border:0;"></td></tr>
  <tr><td style="padding:22px 22px 24px;">
    <div style="margin:0 0 10px 0;font-size:26px;line-height:1.2;font-weight:700;color:#0B1E3F;letter-spacing:-0.01em;">${f.title}</div>
    <div style="margin:0 0 12px 0;font-size:17px;line-height:1.55;color:rgba(11,30,63,0.8);">${f.text}</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 18px 0;">${f.checks.map(check).join('')}
    </table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px 0;background:#FFF1EA;border-left:5px solid #FF6B35;border-radius:10px;border-collapse:separate;">
      <tr><td style="padding:16px 18px;">
        <div style="font-size:13px;${mono}letter-spacing:0.14em;text-transform:uppercase;color:#E8551F;font-weight:700;margin-bottom:6px;">Why it&rsquo;s worth it</div>
        <div style="font-size:17px;line-height:1.5;color:#0B1E3F;font-weight:600;">${f.why}</div>
      </td></tr>
    </table>
    <a href="${f.href}" style="display:inline-block;padding:13px 24px;background:#FF6B35;color:#ffffff;border-radius:999px;font-size:16px;font-weight:700;text-decoration:none;">${f.cta} &rarr;</a>
  </td></tr>
</table>`;

  const body = `
<div style="display:inline-block;padding:4px 10px;background:#FF6B35;color:#ffffff;border-radius:999px;font-size:11px;${mono}letter-spacing:0.14em;text-transform:uppercase;margin-bottom:16px;">Black Friday + Cyber Monday &middot; early</div>
${h1(`${hi}our sale ${italicAccent('starts today')}.`)}
${p('Peak season is peak fraud. Double brokers, fake carriers and edited rate cons all pick up in the busiest freight weeks of the year, so we&rsquo;re not waiting for Friday. Pick the deal that fits you, and see the <strong>two new checks</strong> you get with it below.')}
${offer({ label: 'Monthly plans', big: '40% off', deal: 'your first 3 months', price: `Carrier $29.40/mo ${strike('$49')}`, ends: 'Ends Sunday, Nov 29 &middot; midnight ET', href: `${site}/checkout/carrier`, cta: 'Claim 40% off &rarr;' })}
${offer({ label: 'Annual plans', big: '50% off', deal: 'a full year for the price of 6 months', price: `Carrier $245/yr ${strike('$490')}`, ends: 'Ends Monday, Nov 30 &middot; midnight ET', href: `${site}/checkout/carrier?billing=annual`, cta: 'Get the year for $245 &rarr;' })}
<div style="margin:0 0 36px 0;font-size:13px;line-height:1.6;color:rgba(11,30,63,0.6);">No code needed: the discount is applied at checkout. Team and Fleet plans are included too.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px 0;background:#0B1E3F;border-radius:18px;border-collapse:separate;">
  <tr><td style="padding:30px 26px;text-align:center;">
    <div style="display:inline-block;padding:5px 14px;background:#FF6B35;color:#ffffff;border-radius:999px;font-size:13px;${mono}letter-spacing:0.16em;text-transform:uppercase;font-weight:700;">What&rsquo;s new</div>
    <div style="margin:14px 0 8px 0;font-size:34px;line-height:1.15;font-weight:700;color:#ffffff;letter-spacing:-0.02em;">Two new checks<br><span style="font-family:Georgia,'Times New Roman',serif;font-style:italic;font-weight:400;color:#FF6B35;">that pay for themselves.</span></div>
    <div style="font-size:17px;line-height:1.5;color:rgba(255,255,255,0.78);">Here&rsquo;s what they do, and why they&rsquo;re worth it.</div>
  </td></tr>
</table>
${feature({
  n: '01',
  img: 'pdf-edits',
  alt: 'Haulock PDF forensics check: the line haul changed from $1,400.00 to $1,100.00',
  kicker: 'PDF forensics',
  title: 'See exactly what was changed on your rate con',
  text: 'Upload the rate con. Haulock reads every saved version of the PDF and shows you what changed, right on the page.',
  checks: [
    '<strong>Every edited value, before and after</strong> (line haul $1,400 &rarr; $1,100)',
    'White-out, hidden or moved text',
    'Removed pages and edits made after signing',
    'Each change boxed on the page, ready to show the broker',
  ],
  why: 'On this rate con, $300 was quietly cut from the line haul. That one edit costs more than 3 months of Haulock Carrier at the sale price ($88.20).',
  href: `${site}/verify`,
  cta: 'Check a rate con',
})}
${feature({
  n: '02',
  img: 'inspections',
  alt: 'Inspections per month and the latest roadside inspections',
  kicker: 'Inspections, crashes &amp; alerts',
  title: 'Every roadside inspection. Every crash.',
  text: 'Every carrier check now shows the last 24 months of the carrier&rsquo;s safety record from FMCSA.',
  checks: [
    '<strong>Every roadside inspection and crash</strong>, when and where',
    'Each violation the officer wrote up',
    'Whether a driver or truck was put out of service',
    'An email alert when FMCSA posts a new one on your own DOT (paid plans)',
  ],
  why: 'An active MC number doesn&rsquo;t mean a safe carrier. See out-of-service orders and crashes before the load is on the truck, not after.',
  href: `${site}/verify`,
  cta: 'Look up a carrier',
})}
${p('<strong>Both checks are unlimited on every paid plan</strong>, now 40% off monthly or 50% off a year.')}
${button(`${site}/pricing`, 'See both deals &rarr;')}
${divider()}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">For new subscribers. Monthly: 40% off the first 3 monthly payments, then the regular price. Annual: 50% off the first year, then the regular annual price. Cancel anytime.</div>`;

  return {
    subject: 'Our Black Friday sale starts today: 40% off, or 50% off a year',
    html: baseLayout({
      preview: 'Carrier $29.40/mo or $245 for the whole year. Plus: see exactly what was changed on a rate con.',
      body,
      unsubEmail: args.recipientEmail,
    }),
  };
}

// "What's new" product update: three features with a screenshot (public/email/
// whats-new/, served from the site, so deploy before sending) and five short rows.
// Free/paid tags follow lib/plans.ts. Send as kind 'newsletter'.
export function whatsNewTemplate(args: {
  firstName?: string;
  recipientEmail: string;
  siteUrl: string;
}): { subject: string; html: string } {
  const site = args.siteUrl.replace(/\/$/, '');
  const mono = "font-family:'SF Mono',Menlo,Consolas,monospace;";
  const tag = (label: string, paid = false) =>
    `<span style="display:inline-block;padding:3px 9px;border-radius:999px;font-size:10px;${mono}letter-spacing:0.12em;text-transform:uppercase;background:${paid ? 'rgba(255,107,53,0.12)' : 'rgba(22,163,74,0.1)'};color:${paid ? '#E8551F' : '#16A34A'};">${label}</span>`;
  const link = (path: string, label: string) =>
    `<a href="${site}${path}" style="display:inline-block;margin-top:12px;font-size:14px;font-weight:600;color:#0B1E3F;text-decoration:underline;">${label} &rarr;</a>`;

  const featured = [
    {
      img: 'pdf-edits',
      alt: 'Haulock PDF forensics check: the line haul changed from $1,400.00 to $1,100.00',
      tag: tag('Try 1 free · then $2.99'),
      title: 'See exactly what changed on a rate con',
      text: 'Upload the PDF. Haulock looks at every saved version of the file and shows each changed value before and after, plus white-out, hidden or moved text, removed pages and edits made after signing, boxed on the page.',
      link: link('/verify', 'Check a PDF'),
    },
    {
      img: 'inspections',
      alt: 'Inspections per month and the latest roadside inspections',
      tag: tag('In every lookup · alerts on paid plans'),
      title: 'Every roadside inspection and crash',
      text: 'Reports now list the last 24 months of inspections and crashes: when, where and what the officer found. For your own company, we email you as soon as FMCSA posts a new inspection or crash on your DOT.',
      link: link('/verify', 'Look up a carrier'),
    },
    {
      img: 'coi-check',
      alt: 'COI check: cancellation pending on FMCSA, effective Oct 27, 2026',
      tag: tag('Paid plans', true),
      title: 'Is that COI still active?',
      text: 'Upload a certificate of insurance. Haulock checks it against the insurer&rsquo;s filings with FMCSA, flags pending cancellations, expired dates and low limits, and checks whether the PDF was edited. You get one answer: match, verify or mismatch.',
      link: link('/verify', 'Check a COI'),
    },
  ];
  const rows = [
    { tag: tag('Try 1 free · paid plans', true), title: 'Load planner', text: 'Enter pickup and delivery to get the truck route, empty and loaded miles, drive time with 10-hour breaks, what&rsquo;s left after fuel and driver pay, and your break-even rate per mile.', link: link('/planner', 'Plan a load') },
    { tag: tag('Every plan'), title: 'Officers, phone and email on record', text: 'Reports show the officers on the company&rsquo;s FMCSA filing and the phone and email on record. Call that number and ask for them by name.', link: '' },
    { tag: tag('Every plan'), title: 'Authority history', text: 'We read the full authority history and flag an MC that was reactivated after a long gap, a common fraud pattern.', link: '' },
    { tag: tag('Every plan'), title: 'Share a report as a PDF', text: 'Export any report as a clean PDF, or email it straight to dispatch (up to 10 people) with a note.', link: '' },
    { tag: tag('Paid plans', true), title: 'See how often you&rsquo;re checked', text: 'Claim your company to see how many times your MC was checked on Haulock, week by week (counts only, never who), plus a daily watch on your own FMCSA record.', link: link('/dashboard', 'Open your company') },
  ];

  const featuredHtml = featured
    .map(
      (f) => `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px 0;border:1px solid rgba(11,30,63,0.1);border-radius:14px;border-collapse:separate;overflow:hidden;">
  <tr><td style="background:#F5F3EE;font-size:0;line-height:0;"><img src="${site}/email/whats-new/${f.img}.jpg" width="478" alt="${escapeHtml(f.alt)}" style="display:block;width:100%;max-width:478px;height:auto;border:0;"></td></tr>
  <tr><td style="padding:18px 20px 20px;">
    ${f.tag}
    <div style="margin:10px 0 6px 0;font-size:19px;line-height:1.3;font-weight:600;color:#0B1E3F;">${f.title}</div>
    <div style="font-size:15px;line-height:1.6;color:rgba(11,30,63,0.75);">${f.text}</div>
    ${f.link}
  </td></tr>
</table>`
    )
    .join('');
  const rowsHtml = rows
    .map(
      (r) => `
<tr><td style="padding:16px 0;border-top:1px solid rgba(11,30,63,0.08);">
  ${r.tag}
  <div style="margin:8px 0 4px 0;font-size:16px;line-height:1.35;font-weight:600;color:#0B1E3F;">${r.title}</div>
  <div style="font-size:14px;line-height:1.6;color:rgba(11,30,63,0.72);">${r.text}</div>
  ${r.link}
</td></tr>`
    )
    .join('');

  const hello = args.firstName ? `Hi ${escapeHtml(args.firstName)}, here&rsquo;s` : 'Here&rsquo;s';
  const body = `
<div style="display:inline-block;padding:4px 10px;background:rgba(11,30,63,0.06);color:#0B1E3F;border-radius:999px;font-size:11px;${mono}letter-spacing:0.12em;text-transform:uppercase;margin-bottom:16px;">What&rsquo;s new · October 2026</div>
${h1(`Eight new ways to check a load ${italicAccent('before you haul it.')}`)}
${p(`${hello} what&rsquo;s new on Haulock. You can try most of it free.`)}
${featuredHtml}
<div style="margin:8px 0 4px 0;font-size:11px;${mono}letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);">Also new</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px 0;">${rowsHtml}
</table>
${button(`${site}/dashboard`, 'Open Haulock →')}
${divider()}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">Try 1 lookup, 1 PDF forensics check, 1 full rate con check and 1 load plan free, no credit card. Then $2.99 a PDF forensics check with a lookup included, $4.99 a full load with a broker lookup, PDF forensics check, full rate con check and load plan, or paid plans from $49/month.</div>`;

  return {
    subject: 'New on Haulock: see exactly what changed on a rate con, and 7 more',
    html: baseLayout({
      preview: 'PDF forensics, inspection alerts, COI check, a load planner and more. You can try most of it free.',
      body,
      unsubEmail: args.recipientEmail,
    }),
  };
}

// ---------- Sales emails (admin Sales tab) ----------
// The operator writes plain text (blank line = new paragraph, **bold**,
// bare https:// links) with merge tags already applied. Optionally shows
// the recipient's OWN recent lookups so the email is about their freight,
// not a generic pitch. Users with no lookups get a clearly-labelled
// example check instead — never anyone else's real lookup.

export type SalesEmailLookup = {
  name: string;
  idLabel: string;
  verdict: 'low' | 'medium' | 'high';
  score: number;
  topFlag: string | null;
  flagCount: number;
  at: string;
  recheckedAt?: string | null;
  sample?: 'own';
};

const LOOKUPS_TOKEN = /\{\{\s*lookups\s*\}\}/gi;

function salesParagraph(para: string): string {
  let html = escapeHtml(para);
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong style="color:#0B1E3F;">$1</strong>');
  html = html.replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)])/g, '<a href="$1" style="color:#0B1E3F;text-decoration:underline;">$1</a>');
  html = html.replace(/\n/g, '<br>');
  return p(html);
}

const VERDICT_STYLE: Record<SalesEmailLookup['verdict'], { label: string; bg: string; color: string }> = {
  low: { label: 'Low risk', bg: 'rgba(22,163,74,0.1)', color: '#16A34A' },
  medium: { label: 'Medium risk', bg: 'rgba(245,158,11,0.14)', color: '#B45309' },
  high: { label: 'High risk', bg: 'rgba(220,38,38,0.1)', color: '#DC2626' },
};

const EXAMPLE_LOOKUP: SalesEmailLookup = {
  name: 'Summit Freight Logistics',
  idLabel: 'MC 847291',
  verdict: 'high',
  score: 82,
  topFlag: 'Surety bond cancelled 3 weeks ago',
  flagCount: 3,
  at: '',
};

function lookupRow(l: SalesEmailLookup, last: boolean): string {
  const v = VERDICT_STYLE[l.verdict];
  const fmt = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '');
  // "checked Jun 3 · updated Oct 13" when we re-scanned it before sending.
  const meta = [
    l.idLabel,
    l.sample === 'own' ? (l.at ? `scanned ${fmt(l.at)}` : '') : l.at ? `checked ${fmt(l.at)}` : '',
    l.recheckedAt ? `updated ${fmt(l.recheckedAt)}` : '',
  ].filter(Boolean).join(' · ');
  const flag = l.topFlag
    ? `<div style="margin-top:6px;font-size:13px;color:${l.verdict === 'low' ? 'rgba(11,30,63,0.6)' : v.color};">&#9888; ${escapeHtml(l.topFlag)}${l.flagCount > 1 ? ` <span style="color:rgba(11,30,63,0.45);">+${l.flagCount - 1} more</span>` : ''}</div>`
    : `<div style="margin-top:6px;font-size:13px;color:#16A34A;">&#10003; No warning signs found</div>`;
  return `<tr><td style="padding:14px 16px;${last ? '' : 'border-bottom:1px solid rgba(11,30,63,0.08);'}">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
    <td style="vertical-align:top;">
      <div style="font-size:15px;font-weight:600;color:#0B1E3F;">${escapeHtml(l.name)}</div>
      ${meta ? `<div style="font-size:12px;color:rgba(11,30,63,0.5);font-family:'SF Mono',Menlo,Consolas,monospace;margin-top:2px;">${escapeHtml(meta)}</div>` : ''}
      ${flag}
    </td>
    <td style="vertical-align:top;text-align:right;white-space:nowrap;padding-left:12px;">
      <span style="display:inline-block;padding:4px 10px;background:${v.bg};color:${v.color};border-radius:999px;font-size:12px;font-weight:600;">${v.label} · ${l.score}</span>
    </td>
  </tr></table>
</td></tr>`;
}

// Three cases, each with its own intro line so the operator's message never
// has to guess which one a recipient gets: their own recent checks; a free
// scan of their own company when they've checked nothing ("on us"); or a
// clearly-labelled fictional example when we don't know their company.
function salesLookupsBlock(lookups: SalesEmailLookup[], siteUrl: string): string {
  const example = lookups.length === 0;
  const own = !example && lookups[0].sample === 'own';
  const rows = example ? [EXAMPLE_LOOKUP] : lookups;
  const flagged = rows.filter((l) => l.verdict !== 'low').length;
  const verifyLink = `<a href="${siteUrl}/verify" style="color:#0B1E3F;text-decoration:underline;">haulock.com/verify</a>`;
  const intro = example
    ? 'You haven&rsquo;t checked a company yet. Here&rsquo;s what a check looks like:'
    : own
      ? 'You haven&rsquo;t checked a company yet, so we ran a free check for you, on us. We picked the company we know best: yours. This is what anyone sees when they look you up on Haulock:'
      : 'Here&rsquo;s what you checked recently:';
  const label = example ? 'Example check' : own ? 'Free check · on us' : 'Your recent checks';
  const note = example
    ? `This is an example. Run your own in seconds at ${verifyLink}.`
    : own
      ? `Next time a rate con lands, run the broker through Haulock the same way at ${verifyLink}.`
      : flagged > 0
        ? `Haulock flagged ${flagged === 1 ? 'one of these' : `${flagged} of these`} &mdash; exactly what&rsquo;s easy to miss on a busy day.`
        : `All clear on these. That&rsquo;s the peace of mind you can have on every load.`;
  return `${p(intro)}<div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.5);margin:4px 0 8px 0;">${label}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid rgba(11,30,63,0.1);border-radius:12px;background:#FAF9F6;margin-bottom:10px;">
${rows.map((l, i) => lookupRow(l, i === rows.length - 1)).join('\n')}
</table>
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;margin-bottom:24px;">${note}</div>`;
}

export function salesEmailTemplate(args: {
  subject: string;
  body: string;
  ctaLabel?: string | null;
  ctaUrl?: string | null;
  showLookups: boolean;
  lookups?: SalesEmailLookup[] | null;
  recipientEmail: string;
  siteUrl: string;
}): { subject: string; html: string } {
  const block = args.showLookups ? salesLookupsBlock(args.lookups || [], args.siteUrl) : '';
  const cta = args.ctaLabel && args.ctaUrl && /^https?:\/\//i.test(args.ctaUrl) ? button(escapeHtml(args.ctaUrl), escapeHtml(args.ctaLabel)) : '';
  // A paragraph that is just {{lookups}} marks where the block goes. With
  // no marker it goes after the opening line(s), so the email starts with
  // a human sentence, then shows proof, then the pitch.
  const paras = args.body.trim().split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean);
  let placed = false;
  const parts: string[] = [];
  for (const para of paras) {
    if (/^\{\{\s*lookups\s*\}\}$/i.test(para)) {
      if (block && !placed) parts.push(block);
      placed = true;
      continue;
    }
    const text = para.replace(LOOKUPS_TOKEN, '').trim();
    if (text) parts.push(salesParagraph(text));
  }
  if (block && !placed) {
    const at = paras.length > 1 && paras[0].length < 40 ? 2 : 1;
    parts.splice(Math.min(at, parts.length), 0, block);
  }
  // The button goes above a closing "Thanks, …" sign-off, not under it.
  const lastPara = paras[paras.length - 1] || '';
  if (cta && parts.length > 1 && /^(thanks|thank you|best|cheers|regards|talk soon)\b/i.test(lastPara)) {
    parts.splice(parts.length - 1, 0, cta);
  } else if (cta) {
    parts.push(cta);
  }
  const body = parts.join('\n');
  const preview = args.body.replace(LOOKUPS_TOKEN, '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return {
    subject: args.subject,
    html: baseLayout({ preview, body, unsubEmail: args.recipientEmail }),
  };
}

// Operator notification when an affiliate requests a payout.
export function payoutRequestedTemplate(args: {
  affiliateName: string;
  affiliateEmail: string;
  amountCents: number;
  code: string;
  redemptions: number;
  adminUrl: string;
}): { subject: string; html: string } {
  const amount = `$${(args.amountCents / 100).toFixed(2)}`;
  const body = `
<div style="display:inline-block;padding:4px 10px;background:rgba(255,107,53,0.12);color:#FF6B35;border-radius:999px;font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;margin-bottom:16px;">Payout requested</div>
${h1(`${italicAccent(escapeHtml(args.affiliateName))} requested ${amount}.`)}
<div style="background:rgba(11,30,63,0.04);border-radius:12px;padding:20px 22px;margin:0 0 24px 0;">
  <div style="margin:0 0 12px 0;"><div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin-bottom:4px;">Amount</div><div style="font-size:22px;font-weight:600;color:#0B1E3F;">${escapeHtml(amount)}</div></div>
  <div style="margin:0 0 12px 0;"><div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin-bottom:4px;">Affiliate</div><div style="font-size:15px;color:#0B1E3F;">${escapeHtml(args.affiliateName)} &middot; ${escapeHtml(args.affiliateEmail)}</div></div>
  <div style="margin:0 0 12px 0;"><div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin-bottom:4px;">Promo code</div><div style="font-size:15px;color:#0B1E3F;font-family:'SF Mono',Menlo,Consolas,monospace;">${escapeHtml(args.code)}</div></div>
  <div><div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin-bottom:4px;">Redemptions to date</div><div style="font-size:15px;color:#0B1E3F;">${args.redemptions}</div></div>
</div>
${button(args.adminUrl, 'Review in admin →')}
${p('You promised to pay within 30 days. When you send the money, click <strong>Mark paid</strong> in the admin Affiliates tab so the affiliate sees it cleared and the balance resets.')}
${divider()}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">Internal notification · sent automatically when an affiliate requests a payout.</div>`;
  return {
    subject: `Payout requested: ${amount} — ${args.affiliateName}`,
    html: baseLayout({ preview: `${args.affiliateName} requested ${amount} via code ${args.code}.`, body }),
  };
}

// Affiliate-facing email confirming a payout was sent.
export function payoutSentTemplate(args: {
  affiliateName: string;
  amountCents: number;
  code: string;
  paidAt: string;          // ISO
  recipientEmail: string;
  siteUrl: string;
  notes?: string;
}): { subject: string; html: string } {
  const amount = `$${(args.amountCents / 100).toFixed(2)}`;
  const paidDate = new Date(args.paidAt).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
  const notesBlock = args.notes && args.notes.trim() ? `
<div style="background:rgba(11,30,63,0.04);border-radius:12px;padding:18px 20px;margin:0 0 24px 0;">
  <div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin-bottom:8px;">Note from Haulock</div>
  <div style="font-size:14px;line-height:1.65;color:rgba(11,30,63,0.85);">${escapeHtml(args.notes)}</div>
</div>` : '';
  const body = `
<div style="display:inline-block;padding:4px 10px;background:rgba(22,163,74,0.12);color:#16A34A;border-radius:999px;font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;margin-bottom:16px;">Payout sent</div>
${h1(`${escapeHtml(args.affiliateName.split(' ')[0])}, your ${italicAccent(amount)} is on the way.`)}
<div style="background:linear-gradient(135deg,#16A34A 0%,#15803d 100%);border-radius:14px;padding:22px 24px;margin:0 0 24px 0;color:#ffffff;">
  <div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.14em;text-transform:uppercase;color:rgba(255,255,255,0.7);margin-bottom:6px;">Sent</div>
  <div style="font-size:30px;font-weight:700;color:#ffffff;line-height:1.1;">${escapeHtml(amount)}</div>
  <div style="font-size:14px;color:rgba(255,255,255,0.85);margin-top:8px;">Code <strong style="letter-spacing:0.04em;">${escapeHtml(args.code)}</strong> &middot; paid ${escapeHtml(paidDate)}</div>
</div>
${notesBlock}
${p('Funds should hit your account within a few business days depending on your bank. Your earnings counter on Haulock has been reset for this payout — keep promoting and the next balance starts now.')}
${button(args.siteUrl + '/earnings', 'Open my earnings →')}
${divider()}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">Questions? Reply to this email.</div>`;
  return {
    subject: `Your ${amount} Haulock affiliate payout`,
    html: baseLayout({ preview: `${amount} just left our account — code ${args.code}.`, body, unsubEmail: args.recipientEmail }),
  };
}

// ---------- Forward-to-scan replies (scan@haulock.com) ----------

export type InboundScanResult = {
  kind: 'ratecon' | 'coi' | 'mc';
  filename?: string;
  // Company the check is about and its identifiers line.
  headline: string;
  idLine?: string;
  tone: 'good' | 'warn' | 'bad';
  verdictLabel: string;
  score?: number;
  findings: { tone: 'good' | 'warn' | 'bad' | 'info'; title: string; desc: string }[];
  disclaimer: string;
};

export type InboundReplyMode =
  | { mode: 'full' }
  | { mode: 'preview'; remaining: number }
  | { mode: 'limit'; reason: string; upgrade: boolean }
  | { mode: 'nothing' }
  | { mode: 'error' };

const TONE_COLOR = { good: '#16A34A', warn: '#D97706', bad: '#DC2626', info: 'rgba(11,30,63,0.45)' } as const;
const TONE_BG = { good: 'rgba(22,163,74,0.07)', warn: 'rgba(245,158,11,0.08)', bad: 'rgba(220,38,38,0.06)' } as const;
const KIND_LABEL = { ratecon: 'Rate con · broker check', coi: 'Insurance certificate (COI) check', mc: 'MC / DOT check' } as const;

function scanCard(r: InboundScanResult, maxFindings: number): string {
  const shown = r.findings.slice(0, maxFindings);
  const hidden = r.findings.length - shown.length;
  const rows = shown.map((f) => `
      <tr><td style="padding:8px 0;border-top:1px solid rgba(11,30,63,0.06);">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr>
          <td style="width:10px;vertical-align:top;padding-top:6px;"><div style="width:6px;height:6px;border-radius:50%;background:${TONE_COLOR[f.tone]};"></div></td>
          <td style="padding-left:10px;">
            <div style="font-size:14px;font-weight:600;color:#0B1E3F;">${escapeHtml(f.title)}</div>
            <div style="font-size:13px;color:rgba(11,30,63,0.65);line-height:1.5;">${escapeHtml(f.desc)}</div>
          </td>
        </tr></table>
      </td></tr>`).join('');
  return `
<div style="background:${TONE_BG[r.tone]};border:1px solid ${TONE_COLOR[r.tone]}33;border-radius:12px;padding:20px;margin:0 0 20px 0;">
  <div style="font-size:11px;font-family:'SF Mono',Menlo,Consolas,monospace;letter-spacing:0.12em;text-transform:uppercase;color:rgba(11,30,63,0.55);margin-bottom:6px;">${KIND_LABEL[r.kind]}${r.filename ? ` · ${escapeHtml(r.filename)}` : ''}</div>
  <div style="font-size:20px;font-weight:600;color:#0B1E3F;margin-bottom:2px;">${escapeHtml(r.headline)}</div>
  ${r.idLine ? `<div style="font-size:13px;font-family:'SF Mono',Menlo,Consolas,monospace;color:rgba(11,30,63,0.55);margin-bottom:12px;">${escapeHtml(r.idLine)}</div>` : ''}
  <div style="display:inline-block;padding:5px 12px;background:${TONE_COLOR[r.tone]};color:#ffffff;border-radius:6px;font-size:13px;font-weight:600;margin-bottom:${shown.length ? '12px' : '0'};">${escapeHtml(r.verdictLabel)}${r.score != null ? ` · ${r.score}/100` : ''}</div>
  ${shown.length ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">${rows}</table>` : ''}
  ${hidden > 0 ? `<div style="font-size:13px;color:rgba(11,30,63,0.6);margin-top:8px;">+ ${hidden} more finding${hidden === 1 ? '' : 's'} in the full report</div>` : ''}
</div>`;
}

export function inboundScanReplyTemplate(args: {
  results: InboundScanResult[];
  reply: InboundReplyMode;
  siteUrl: string;
  scanAddress: string;
  hasAccount: boolean;
}): { html: string; preview: string } {
  const { results, reply, siteUrl, scanAddress, hasAccount } = args;
  const signup = `${siteUrl}/signup?ref=email-scan`;
  let body = '';
  let preview = '';

  if (reply.mode === 'full' || reply.mode === 'preview') {
    const worst = results.some((r) => r.tone === 'bad') ? 'bad' : results.some((r) => r.tone === 'warn') ? 'warn' : 'good';
    const lead = worst === 'bad' ? 'We found things that don’t check out.' : worst === 'warn' ? 'A few things to confirm before you book.' : 'Nothing stood out in our checks.';
    preview = `${results[0]?.verdictLabel || 'Your Haulock check'} — ${results[0]?.headline || ''}`;
    body += h1(`Your Haulock check is ${italicAccent('ready.')}`);
    body += p(lead);
    body += results.map((r) => scanCard(r, reply.mode === 'full' ? 6 : 1)).join('');
    if (reply.mode === 'full') {
      body += button(`${siteUrl}/history`, 'Open in your Haulock history →');
    } else {
      body += p(`This is a preview. Full email reports, with every finding and the complete FMCSA record, are included on paid plans.${hasAccount ? '' : ' A free account lets you run broker lookups and PDF forensics checks in the app.'}${reply.remaining > 0 ? ` You have ${reply.remaining} free email check${reply.remaining === 1 ? '' : 's'} left this month.` : ''}`);
      body += button(hasAccount ? `${siteUrl}/plan` : signup, hasAccount ? 'See plans →' : 'Create a free account →');
    }
    body += divider();
    body += results
      .map((r) => r.disclaimer)
      .filter((d, i, arr) => arr.indexOf(d) === i)
      .map((d) => `<div style="font-size:12px;color:rgba(11,30,63,0.55);line-height:1.6;margin-bottom:8px;">${escapeHtml(d)}</div>`)
      .join('');
  } else if (reply.mode === 'limit') {
    preview = 'You’ve reached your email check limit for this month';
    body += h1(`You’ve used this month’s ${italicAccent('email checks.')}`);
    body += p(escapeHtml(reply.reason));
    body += button(reply.upgrade ? `${siteUrl}/plan` : signup, reply.upgrade ? 'Upgrade your plan →' : 'Create a free account →');
  } else if (reply.mode === 'nothing') {
    preview = 'Attach the rate con or COI and send it again';
    body += h1(`We didn’t find anything ${italicAccent('to check.')}`);
    body += p(`Forward the email with the <strong>rate confirmation</strong> or <strong>certificate of insurance (COI)</strong> attached as a PDF, or include the MC or DOT number in your message, and send it to <strong>${escapeHtml(scanAddress)}</strong> again.`);
  } else {
    preview = 'We couldn’t finish this check';
    body += h1(`We couldn’t finish ${italicAccent('this check.')}`);
    body += p('Something went wrong reading your attachment. Try again in a few minutes, or upload it at haulock.com. If it keeps happening, reply to contact@haulock.com.');
  }

  body += `<div style="font-size:12px;color:rgba(11,30,63,0.5);line-height:1.6;margin-top:16px;">Haulock doesn’t keep your attachments. ${hasAccount ? 'The result is saved to your Haulock history.' : ''}</div>`;
  return {
    preview,
    html: baseLayout({
      preview,
      body,
      reason: `You’re receiving this because you emailed <a href="mailto:${scanAddress}" style="color:rgba(11,30,63,0.7);text-decoration:underline;">${scanAddress}</a>.`,
    }),
  };
}

// ---------- Verified reports ----------

export type ReportEmailFacts = {
  reporterName: string;
  reporterRole: string;      // "Carrier", "Broker", "Driver", "Shipper"
  subjectName: string;
  categoryLabel: string;
  loadRef: string;
  incidentDate: string;      // YYYY-MM-DD
  amount: number | null;
};

function reportFactsTable(f: ReportEmailFacts): string {
  const row = (label: string, value: string) => `
    <tr>
      <td style="padding:10px 0;border-bottom:1px solid rgba(11,30,63,0.08);font-size:13px;color:rgba(11,30,63,0.6);vertical-align:top;width:38%;">${escapeHtml(label)}</td>
      <td style="padding:10px 0;border-bottom:1px solid rgba(11,30,63,0.08);font-size:14px;color:#0B1E3F;vertical-align:top;">${escapeHtml(value)}</td>
    </tr>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px 0;">
    ${row('Reported by', `${f.reporterName} (verified ${f.reporterRole.toLowerCase()})`)}
    ${row('What they reported', f.categoryLabel)}
    ${row('Load / reference', f.loadRef)}
    ${row('Date', f.incidentDate)}
    ${f.amount != null ? row('Amount', `$${f.amount.toLocaleString('en-US')}`) : ''}
  </table>`;
}

// To the reported company, at the email on its FMCSA filing, when a report
// about it is published: what was reported and how to reply.
export function reportNoticeTemplate(args: { facts: ReportEmailFacts; siteUrl: string }): { subject: string; html: string } {
  const f = args.facts;
  const body = `
${h1(`A report about ${escapeHtml(f.subjectName)} was published on Haulock`)}
${p(`Haulock is a verification service used by carriers, brokers and drivers. A verified ${escapeHtml(f.reporterRole.toLowerCase())} filed the report below about your company. It is their statement, not a finding by Haulock.`)}
${reportFactsTable(f)}
${p('<strong style="color:#0B1E3F;">You can reply publicly, free.</strong> Create a Haulock account, confirm the company is yours (we email a code to this address), and your reply is shown right under the report. If the matter is settled, the reporter can mark it resolved.')}
${button(`${args.siteUrl}/reports`, 'See the report and reply')}
${divider()}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">Think the report is false? Reply to it, and write to <a href="mailto:contact@haulock.com" style="color:#0B1E3F;text-decoration:underline;">contact@haulock.com</a> with what shows it. We remove reports that are shown to be false or that a court orders removed.</div>`;
  return {
    subject: `A report about ${f.subjectName} was published on Haulock`,
    html: baseLayout({ preview: `${f.reporterName} reported: ${f.categoryLabel}`, body, reason: `You&rsquo;re receiving this because this address is on ${escapeHtml(f.subjectName)}&rsquo;s FMCSA filing.` }),
  };
}

// To the reporter, when an admin publishes or declines their report.
export function reportDecisionTemplate(args: { facts: ReportEmailFacts; published: boolean; reason?: string | null; siteUrl: string }): { subject: string; html: string } {
  const f = args.facts;
  const body = args.published
    ? `
${h1(`Your report about ${escapeHtml(f.subjectName)} is published`)}
${p('It now shows on that company&rsquo;s Haulock report and counts in its score. We&rsquo;ve told the company, and they can reply publicly.')}
${reportFactsTable(f)}
${p('If it gets settled, open the report and mark it resolved. You can also withdraw it at any time.')}
${button(`${args.siteUrl}/reports`, 'Open my reports')}`
    : `
${h1(`We didn&rsquo;t publish your report about ${escapeHtml(f.subjectName)}`)}
${args.reason ? p(`<strong style="color:#0B1E3F;">Why:</strong> ${escapeHtml(args.reason)}`) : ''}
${reportFactsTable(f)}
${p('Reports need to state what happened on one load, with a document that shows it. You can file it again with the missing piece.')}
${button(`${args.siteUrl}/reports`, 'Open my reports')}`;
  return {
    subject: args.published ? `Your report about ${f.subjectName} is published` : `Your report about ${f.subjectName} wasn't published`,
    html: baseLayout({ preview: args.published ? 'It now shows on their Haulock report.' : args.reason || 'See what was missing.', body }),
  };
}

// Report alerts (paid plans): to an account that monitors its own company,
// or has the company on its watchlist, when a report about it is published.
export function reportAlertTemplate(args: { facts: ReportEmailFacts; own: boolean; recipientEmail: string; siteUrl: string }): { subject: string; html: string } {
  const f = args.facts;
  const body = `
${h1(args.own ? `A report about your company was just published` : `New report about ${escapeHtml(f.subjectName)}`)}
${p(args.own
    ? `A verified ${escapeHtml(f.reporterRole.toLowerCase())} filed a report about <strong style="color:#0B1E3F;">${escapeHtml(f.subjectName)}</strong>. Anyone who checks your company on Haulock can see it. You can reply publicly under it right now.`
    : `<strong style="color:#0B1E3F;">${escapeHtml(f.subjectName)}</strong> is on your watchlist. A verified ${escapeHtml(f.reporterRole.toLowerCase())} just filed a report about them.`)}
${reportFactsTable(f)}
${button(`${args.siteUrl}/reports`, args.own ? 'Read it and reply' : 'Read the report')}
${divider()}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">Reports are the reporter&rsquo;s own statement, not a finding by Haulock. Report alerts are part of your paid plan; turn watchlist emails off in Settings.</div>`;
  return {
    subject: args.own ? `A report about your company was published on Haulock` : `Watchlist: new report about ${f.subjectName}`,
    html: baseLayout({ preview: `${f.reporterName} reported: ${f.categoryLabel}`, body, unsubEmail: args.recipientEmail }),
  };
}

// Product update for every registered user: verified reports, insurance
// cancellation countdowns, Motus. Prepared only: nothing sends it yet.
export function reportsLaunchTemplate(args: { recipientEmail: string; siteUrl: string }): { subject: string; html: string } {
  const item = (title: string, tag: string, text: string) => `
    <tr><td style="padding:14px 0;border-bottom:1px solid rgba(11,30,63,0.08);">
      <div style="font-size:15px;font-weight:600;color:#0B1E3F;">${title} <span style="display:inline-block;margin-left:6px;padding:2px 8px;border-radius:999px;background:${tag === 'Free' ? 'rgba(22,163,74,0.12)' : tag === 'Paid plans' ? 'rgba(11,30,63,0.07)' : 'rgba(255,107,53,0.12)'};color:${tag === 'Free' ? '#16A34A' : tag === 'Paid plans' ? 'rgba(11,30,63,0.65)' : '#FF6B35'};font-size:10px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;">${tag}</span></div>
      <div style="font-size:14px;color:rgba(11,30,63,0.7);line-height:1.6;margin-top:4px;">${text}</div>
    </td></tr>`;
  const body = `
${h1(`New in Haulock: everyone in freight, ${italicAccent('on the record')}`)}
${p('We&rsquo;ve added four things to your account. The first one is free on every plan.')}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px 0;">
  ${item('Verified reports', 'Free', 'Carriers report brokers, brokers report carriers, and shippers report and can be reported. Only verified reporters, one load per report with documents, and the other side can reply publicly.')}
  ${item('Insurance cancellation countdown', 'New', 'Every report lists each insurance filing with the date it took effect. When an insurer files to cancel, usually 30 days ahead, you see the date and the days left, and your watchlist emails you that day.')}
  ${item('FMCSA Motus, side by side', 'New', 'FMCSA now records changes in its Motus system first. When Motus is newer than FMCSA&rsquo;s other records, your report shows both, along with the last FMCSA audit and the BOC-3 process agent.')}
  ${item('Report alerts', 'Paid plans', 'An email the moment a report is published about your company or one on your watchlist.')}
</table>
${button(`${args.siteUrl}/reports`, 'See what&rsquo;s new')}
${divider()}
<div style="font-size:13px;color:rgba(11,30,63,0.55);line-height:1.6;">Had a load go wrong? Filing a report takes a few minutes and helps the next carrier, broker or driver who deals with that company.</div>`;
  return {
    subject: 'New in Haulock: verified reports, insurance cancellation alerts, and Motus',
    html: baseLayout({ preview: 'Report a broker, carrier or shipper, free. Plus insurance cancellation countdowns and FMCSA Motus.', body, unsubEmail: args.recipientEmail }),
  };
}
