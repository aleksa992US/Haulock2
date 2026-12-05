// Pay as you go (plan id 'free', shown as "Pay as you go"):
//   - a new account can try 1 broker/carrier lookup, 1 PDF scan and 1 load
//     plan free in its first TRIAL_DAYS;
//   - after that it buys PDF scans through Stripe Checkout, priced per scan
//     by how many are bought at once (PDF_PRICE_TIERS), and every PDF scan
//     bought comes with 1 broker/carrier lookup. Lookups aren't sold alone.
//   - the load planner, watchlist, rate con scans and COI checks are on
//     paid plans only.
// Paid plans are unlimited and never touch this.
//
// Credits live in public.pdf_credits, a ledger: +N per purchase (one row per
// Checkout Session and kind, so a purchase is never granted twice), -1 per
// use. kind is 'pdf' or 'lookup'. The balance of a kind is the sum.

import type Stripe from 'stripe';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getEmailSiteUrl, isResendConfigured, paygPurchaseEmailTemplate, sendEmail } from '@/lib/email';

export type CreditKind = 'pdf' | 'lookup';

// Price per PDF scan by quantity: 1-4 at $2.99, 5-9 at $2.60, 10+ at $2.30.
export type PdfPriceTier = { min: number; cents: number };
export const PDF_PRICE_TIERS: PdfPriceTier[] = [
  { min: 1, cents: 299 },
  { min: 5, cents: 260 },
  { min: 10, cents: 230 },
];
export const PDF_MAX_QUANTITY = 50;
export const TRIAL_DAYS = 30;
export const PDF_CHECK_PRICE = '$2.99';

// The quantity as a whole number 1..PDF_MAX_QUANTITY, or null.
export function pdfQuantity(q: unknown): number | null {
  const n = Number(q);
  return Number.isInteger(n) && n >= 1 && n <= PDF_MAX_QUANTITY ? n : null;
}
export function unitCentsFor(qty: number): number {
  let cents = PDF_PRICE_TIERS[0].cents;
  for (const t of PDF_PRICE_TIERS) if (qty >= t.min) cents = t.cents;
  return cents;
}

export async function creditBalance(svc: SupabaseClient, userId: string, kind: CreditKind = 'pdf'): Promise<number> {
  let total = 0;
  for (let from = 0; ; from += 1000) {
    const { data, error } = await svc.from('pdf_credits').select('delta').eq('user_id', userId).eq('kind', kind).order('id').range(from, from + 999);
    if (error) throw new Error(error.message);
    for (const r of data || []) total += Number((r as any).delta) || 0;
    if (!data || data.length < 1000) break;
  }
  return total;
}

// The trial window: the account's first TRIAL_DAYS.
export function trialWindow(user: { created_at?: string }) {
  const created = Date.parse(user.created_at || '');
  const endsAt = Number.isFinite(created) ? new Date(created + TRIAL_DAYS * 86_400_000) : new Date(0);
  return { open: Date.now() < endsAt.getTime(), endsAt: endsAt.toISOString() };
}

// The one free use of a lookups-table source ('forensics' = PDF scan,
// 'quick' = broker/carrier lookup): open in the trial window, and only if
// the account has never used it.
export async function trialStatus(svc: SupabaseClient, user: { id: string; created_at?: string }, source: 'forensics' | 'quick') {
  const w = trialWindow(user);
  const { count } = await svc.from('lookups').select('id', { count: 'exact', head: true }).eq('user_id', user.id).eq('source', source);
  const used = (count ?? 0) > 0;
  return { available: !used && w.open, endsAt: w.endsAt, used };
}
export const pdfTrialStatus = (svc: SupabaseClient, user: { id: string; created_at?: string }) => trialStatus(svc, user, 'forensics');

// Take one credit. The row goes in first and the balance is read after, so
// two uses racing for the last credit can't both pass (both see -1 and
// give theirs back). Returns the row id, to give the credit back if the
// use doesn't happen.
export async function takeCredit(svc: SupabaseClient, userId: string, kind: CreditKind = 'pdf'): Promise<{ ok: boolean; rowId: number | null; balance: number }> {
  const { data, error } = await svc.from('pdf_credits').insert({ user_id: userId, delta: -1, reason: 'use', kind }).select('id').single();
  if (error) throw new Error(error.message);
  const rowId = (data as any).id as number;
  const balance = await creditBalance(svc, userId, kind);
  if (balance < 0) {
    await svc.from('pdf_credits').delete().eq('id', rowId);
    return { ok: false, rowId: null, balance: balance + 1 };
  }
  return { ok: true, rowId, balance };
}

export async function returnCredit(svc: SupabaseClient, rowId: number | null) {
  if (rowId != null) await svc.from('pdf_credits').delete().eq('id', rowId);
}

// Credit a paid Checkout Session to its user: N PDF scans and N lookups.
// Safe to call more than once (the success page and the webhook both do):
// (session id, kind) is unique, and both rows go in one insert.
export async function grantPurchase(svc: SupabaseClient, session: Stripe.Checkout.Session): Promise<{ granted: boolean; credits: number; userId: string | null; reason?: string }> {
  const meta = session.metadata || {};
  const userId = meta.user_id || null;
  const credits = Number(meta.credits);
  if (meta.product !== 'haulock' || meta.kind !== 'pdf_credits' || !userId) return { granted: false, credits: 0, userId, reason: 'not a PDF credit purchase' };
  if (!Number.isInteger(credits) || credits <= 0 || credits > 100) return { granted: false, credits: 0, userId, reason: 'bad credit count' };
  if (session.payment_status !== 'paid') return { granted: false, credits: 0, userId, reason: 'not paid' };
  const base = { user_id: userId, delta: credits, reason: 'purchase', stripe_session_id: session.id };
  const { error } = await svc.from('pdf_credits').insert([
    { ...base, kind: 'pdf', amount_cents: session.amount_total ?? null },
    { ...base, kind: 'lookup', amount_cents: 0 },
  ]);
  if (error) {
    if ((error as any).code === '23505') return { granted: false, credits, userId, reason: 'already granted' };
    throw new Error(error.message);
  }
  // Confirmation email, once: only the call that granted the credits gets here.
  const to = session.customer_details?.email || session.customer_email || null;
  if (to && isResendConfigured()) {
    try {
      const [editChecks, companyChecks] = await Promise.all([creditBalance(svc, userId, 'pdf'), creditBalance(svc, userId, 'lookup')]);
      const firstName = String(session.customer_details?.name || '').trim().split(/\s+/)[0] || '';
      const tpl = paygPurchaseEmailTemplate({ firstName, recipientEmail: to, siteUrl: getEmailSiteUrl(), quantity: credits, amountCents: session.amount_total ?? null, editChecks, companyChecks });
      await sendEmail({ to, subject: tpl.subject, html: tpl.html, kind: 'payg_purchase' });
    } catch (e: any) {
      console.error('[pdf-credits] purchase email failed (credits were added):', e?.message);
    }
  }
  return { granted: true, credits, userId };
}
