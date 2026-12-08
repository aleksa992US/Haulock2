// Pay as you go (plan id 'free', shown as "Pay as you go"):
//   - a new account can try 1 broker/carrier lookup, 1 PDF scan and 1 load
//     plan free in its first TRIAL_DAYS;
//   - a new account can also try 1 full rate con check free in that window;
//   - after that it buys one of two products through Stripe Checkout
//     (PAYG_PRODUCTS):
//       'pdf'  PDF forensics check, $2.99 ($2.60 from 5, $2.30 from 10):
//              adds 1 'pdf' and 1 'lookup' credit each;
//       'load' Full load, $4.99 ($3.99 from 10): adds 1 of each kind,
//              'lookup', 'pdf', 'ratecon' and 'plan'.
//   - the watchlist and COI checks are on paid plans only.
// Paid plans are unlimited and never touch this.
//
// Credits live in public.pdf_credits, a ledger: +N per purchase (one row per
// Checkout Session and kind, so a purchase is never granted twice), -1 per
// use. kind is 'pdf', 'lookup', 'ratecon' or 'plan'. The balance of a kind
// is the sum. Purchases from before there were two products have no
// payg_product in their metadata: they were PDF forensics checks.

import type Stripe from 'stripe';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getEmailSiteUrl, isResendConfigured, paygPurchaseEmailTemplate, sendEmail } from '@/lib/email';

export type CreditKind = 'pdf' | 'lookup' | 'ratecon' | 'plan';
export const CREDIT_KINDS: CreditKind[] = ['lookup', 'pdf', 'ratecon', 'plan'];

// The two things Pay as you go sells, priced per unit by quantity.
export type PdfPriceTier = { min: number; cents: number };
export type PaygProduct = 'pdf' | 'load';
export const PAYG_PRODUCTS: Record<PaygProduct, { name: string; description: string; tiers: PdfPriceTier[]; kinds: CreditKind[] }> = {
  pdf: {
    name: 'Haulock PDF forensics check',
    description: 'Each check includes 1 broker/carrier lookup. Credits never expire.',
    tiers: [{ min: 1, cents: 299 }, { min: 5, cents: 260 }, { min: 10, cents: 230 }],
    kinds: ['lookup', 'pdf'],
  },
  load: {
    name: 'Haulock full load',
    description: 'Each load includes 1 broker/carrier lookup, 1 PDF forensics check, 1 full rate con check and 1 load plan. Credits never expire.',
    tiers: [{ min: 1, cents: 499 }, { min: 10, cents: 399 }],
    kinds: ['lookup', 'pdf', 'ratecon', 'plan'],
  },
};
export const PDF_PRICE_TIERS = PAYG_PRODUCTS.pdf.tiers;
export const PDF_MAX_QUANTITY = 50;
export const TRIAL_DAYS = 30;
export const PDF_PRICE = '$2.99';
export const LOAD_PRICE = '$4.99';
export const paygProduct = (v: unknown): PaygProduct => (v === 'load' ? 'load' : 'pdf');

// The quantity as a whole number 1..PDF_MAX_QUANTITY, or null.
export function pdfQuantity(q: unknown): number | null {
  const n = Number(q);
  return Number.isInteger(n) && n >= 1 && n <= PDF_MAX_QUANTITY ? n : null;
}
export function unitCentsFor(qty: number, product: PaygProduct = 'pdf'): number {
  const tiers = PAYG_PRODUCTS[product].tiers;
  let cents = tiers[0].cents;
  for (const t of tiers) if (qty >= t.min) cents = t.cents;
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
// 'quick' = broker/carrier lookup, 'ratecon' = full rate con check): open in the trial window, and only if
// the account has never used it.
export async function trialStatus(svc: SupabaseClient, user: { id: string; created_at?: string }, source: 'forensics' | 'quick' | 'ratecon') {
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

// Credit a paid Checkout Session to its user: N of its product, i.e. N
// credits of each kind the product includes. Safe to call more than once (the success page and the webhook
// both do): (session id, kind) is unique, and all rows go in one insert.
export async function grantPurchase(svc: SupabaseClient, session: Stripe.Checkout.Session): Promise<{ granted: boolean; credits: number; userId: string | null; reason?: string }> {
  const meta = session.metadata || {};
  const userId = meta.user_id || null;
  const credits = Number(meta.credits);
  if (meta.product !== 'haulock' || meta.kind !== 'pdf_credits' || !userId) return { granted: false, credits: 0, userId, reason: 'not a PDF credit purchase' };
  if (!Number.isInteger(credits) || credits <= 0 || credits > 100) return { granted: false, credits: 0, userId, reason: 'bad credit count' };
  if (session.payment_status !== 'paid') return { granted: false, credits: 0, userId, reason: 'not paid' };
  const product = paygProduct(meta.payg_product);
  const base = { user_id: userId, delta: credits, reason: 'purchase', stripe_session_id: session.id };
  // Both products include a PDF forensics check, so the amount sits on the
  // 'pdf' row only and revenue reads count it once.
  const { error } = await svc.from('pdf_credits').insert(
    PAYG_PRODUCTS[product].kinds.map((kind) => ({ ...base, kind, amount_cents: kind === 'pdf' ? session.amount_total ?? null : 0 })),
  );
  if (error) {
    if ((error as any).code === '23505') return { granted: false, credits, userId, reason: 'already granted' };
    throw new Error(error.message);
  }
  // Confirmation email, once: only the call that granted the credits gets here.
  const to = session.customer_details?.email || session.customer_email || null;
  if (to && isResendConfigured()) {
    try {
      const [editChecks, companyChecks, rateConChecks, loadPlans] = await Promise.all([
        creditBalance(svc, userId, 'pdf'), creditBalance(svc, userId, 'lookup'), creditBalance(svc, userId, 'ratecon'), creditBalance(svc, userId, 'plan'),
      ]);
      const firstName = String(session.customer_details?.name || '').trim().split(/\s+/)[0] || '';
      const tpl = paygPurchaseEmailTemplate({ firstName, recipientEmail: to, siteUrl: getEmailSiteUrl(), product, quantity: credits, amountCents: session.amount_total ?? null, editChecks, companyChecks, rateConChecks, loadPlans });
      await sendEmail({ to, subject: tpl.subject, html: tpl.html, kind: 'payg_purchase' });
    } catch (e: any) {
      console.error('[pdf-credits] purchase email failed (credits were added):', e?.message);
    }
  }
  return { granted: true, credits, userId };
}
