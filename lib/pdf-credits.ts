// Pay-per-use PDF checks for plans without them (the Free plan,
// limits.pdfForensics === 0): one free check in the account's first month,
// then prepaid credits bought through Stripe Checkout, priced per check by
// how many are bought at once (PDF_PRICE_TIERS). Paid plans
// stay unlimited and never touch this.
//
// Credits live in public.pdf_credits (supabase/migrations/20261205_pdf_credits.sql),
// a ledger: +N per purchase (one row per Checkout Session, so a purchase is
// never granted twice), -1 per check. The balance is the sum.

import type Stripe from 'stripe';
import type { SupabaseClient } from '@supabase/supabase-js';

// Price per check by quantity: 1-4 at $2.99, 5-9 at $2.60, 10+ at $2.30.
export type PdfPriceTier = { min: number; cents: number };
export const PDF_PRICE_TIERS: PdfPriceTier[] = [
  { min: 1, cents: 299 },
  { min: 5, cents: 260 },
  { min: 10, cents: 230 },
];
export const PDF_MAX_QUANTITY = 50;
export const PDF_TRIAL_DAYS = 30;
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

export async function creditBalance(svc: SupabaseClient, userId: string): Promise<number> {
  let total = 0;
  for (let from = 0; ; from += 1000) {
    const { data, error } = await svc.from('pdf_credits').select('delta').eq('user_id', userId).order('id').range(from, from + 999);
    if (error) throw new Error(error.message);
    for (const r of data || []) total += Number((r as any).delta) || 0;
    if (!data || data.length < 1000) break;
  }
  return total;
}

// The one free check: open during the account's first PDF_TRIAL_DAYS, and
// only if the account has never run a PDF check.
export async function pdfTrialStatus(svc: SupabaseClient, user: { id: string; created_at?: string }) {
  const created = Date.parse(user.created_at || '');
  const endsAt = Number.isFinite(created) ? new Date(created + PDF_TRIAL_DAYS * 86_400_000) : new Date(0);
  const { count } = await svc.from('lookups').select('id', { count: 'exact', head: true }).eq('user_id', user.id).eq('source', 'forensics');
  const used = (count ?? 0) > 0;
  return { available: !used && Date.now() < endsAt.getTime(), endsAt: endsAt.toISOString(), used };
}

// Take one credit. The row goes in first and the balance is read after, so
// two checks racing for the last credit can't both pass (both see -1 and
// give theirs back). Returns the row id, to give the credit back if the
// check can't run.
export async function takeCredit(svc: SupabaseClient, userId: string): Promise<{ ok: boolean; rowId: number | null; balance: number }> {
  const { data, error } = await svc.from('pdf_credits').insert({ user_id: userId, delta: -1, reason: 'use' }).select('id').single();
  if (error) throw new Error(error.message);
  const rowId = (data as any).id as number;
  const balance = await creditBalance(svc, userId);
  if (balance < 0) {
    await svc.from('pdf_credits').delete().eq('id', rowId);
    return { ok: false, rowId: null, balance: balance + 1 };
  }
  return { ok: true, rowId, balance };
}

export async function returnCredit(svc: SupabaseClient, rowId: number | null) {
  if (rowId != null) await svc.from('pdf_credits').delete().eq('id', rowId);
}

// Credit a paid Checkout Session to its user. Safe to call more than once
// (the success page and the webhook both do): the session id is unique.
export async function grantPurchase(svc: SupabaseClient, session: Stripe.Checkout.Session): Promise<{ granted: boolean; credits: number; userId: string | null; reason?: string }> {
  const meta = session.metadata || {};
  const userId = meta.user_id || null;
  const credits = Number(meta.credits);
  if (meta.product !== 'haulock' || meta.kind !== 'pdf_credits' || !userId) return { granted: false, credits: 0, userId, reason: 'not a PDF credit purchase' };
  if (!Number.isInteger(credits) || credits <= 0 || credits > 100) return { granted: false, credits: 0, userId, reason: 'bad credit count' };
  if (session.payment_status !== 'paid') return { granted: false, credits: 0, userId, reason: 'not paid' };
  const { error } = await svc.from('pdf_credits').insert({
    user_id: userId,
    delta: credits,
    reason: 'purchase',
    stripe_session_id: session.id,
    amount_cents: session.amount_total ?? null,
  });
  if (error) {
    if ((error as any).code === '23505') return { granted: false, credits, userId, reason: 'already granted' };
    throw new Error(error.message);
  }
  return { granted: true, credits, userId };
}
