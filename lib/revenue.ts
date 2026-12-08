import { planFromPriceId } from './stripe';

// Revenue math for the admin Revenue card, kept pure so it can be tested
// without Stripe. Input, as returned by the API pinned in lib/stripe.ts
// (2025-01-27.acacia):
//   - paid invoices (subscriptions), with charge.balance_transaction expanded;
//   - completed Checkout Sessions for Pay as you go purchases (one-time
//     payments, which have no invoice), with payment_intent.latest_charge.
//     balance_transaction expanded when the key allows it.
// `invoices` counts every payment of either kind; `payg` counts the Pay as
// you go ones among them, and `paygGross` their amount.

export type RevenueTotals = { gross: number; refunded: number; fees: number; net: number; invoices: number; payg: number; paygGross: number };
export const emptyTotals = (): RevenueTotals => ({ gross: 0, refunded: 0, fees: 0, net: 0, invoices: 0, payg: 0, paygGross: 0 });

// One order for the admin's recent orders list.
export type RevenueOrder = { at: number; kind: 'subscription' | 'payg'; email: string | null; amount: number; refunded: number; detail: string };

const monthKey = (unix: number) => {
  const d = new Date(unix * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};
function addTo(byMonth: Map<string, RevenueTotals>, allTime: RevenueTotals, at: number, paid: number, refunded: number, fee: number, payg: boolean) {
  const key = monthKey(at);
  const m = byMonth.get(key) || emptyTotals();
  for (const t of [allTime, m]) {
    t.gross += paid; t.refunded += refunded; t.fees += fee; t.net += paid - refunded - fee; t.invoices += 1;
    if (payg) { t.payg += 1; t.paygGross += paid; }
  }
  byMonth.set(key, m);
}

// The Stripe account is shared with other products: count an invoice only
// when it's for a Haulock subscription or a Haulock price.
export function isHaulockInvoice(inv: any): boolean {
  if (inv?.subscription_details?.metadata?.product === 'haulock') return true;
  const lines: any[] = inv?.lines?.data || [];
  return lines.some((l) => planFromPriceId(l?.price?.id || l?.plan?.id || null));
}

export function addInvoice(byMonth: Map<string, RevenueTotals>, allTime: RevenueTotals, inv: any, orders?: RevenueOrder[]): boolean {
  if (!isHaulockInvoice(inv)) return false;
  const paid = Number(inv.amount_paid) || 0;
  if (paid <= 0) return false;
  const charge: any = inv.charge && typeof inv.charge === 'object' ? inv.charge : null;
  const refunded = Math.min(paid, Number(charge?.amount_refunded) || 0);
  const fee = Number(charge?.balance_transaction?.fee) || 0;
  const paidAt = Number(inv.status_transitions?.paid_at) || Number(inv.created);
  addTo(byMonth, allTime, paidAt, paid, refunded, fee, false);
  const line = (inv?.lines?.data || [])[0];
  orders?.push({ at: paidAt, kind: 'subscription', email: inv.customer_email || null, amount: paid, refunded, detail: String(line?.description || 'Subscription') });
  return true;
}

// A Pay as you go purchase: a paid Checkout Session tagged by
// app/api/pdf-credits/checkout (metadata product 'haulock', kind 'pdf_credits').
export function isPaygSession(s: any): boolean {
  return s?.metadata?.product === 'haulock' && s?.metadata?.kind === 'pdf_credits' && s?.payment_status === 'paid';
}

export function addPaygSession(byMonth: Map<string, RevenueTotals>, allTime: RevenueTotals, s: any, orders?: RevenueOrder[]): boolean {
  if (!isPaygSession(s)) return false;
  const paid = Number(s.amount_total) || 0;
  if (paid <= 0) return false;
  const pi: any = s.payment_intent && typeof s.payment_intent === 'object' ? s.payment_intent : null;
  const charge: any = pi?.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
  const refunded = Math.min(paid, Number(charge?.amount_refunded) || 0);
  const fee = Number(charge?.balance_transaction?.fee) || 0;
  const at = Number(charge?.created) || Number(s.created);
  addTo(byMonth, allTime, at, paid, refunded, fee, true);
  const n = Number(s.metadata?.credits) || 0;
  orders?.push({ at, kind: 'payg', email: s.customer_details?.email || s.customer_email || null, amount: paid, refunded, detail: s.metadata?.payg_product === 'load' ? `${n} full load${n === 1 ? '' : 's'}` : `${n} PDF forensics check${n === 1 ? '' : 's'}` });
  return true;
}

export function summarizeRevenue(byMonth: Map<string, RevenueTotals>, allTime: RevenueTotals, now: Date = new Date()) {
  const months = Array.from({ length: 12 }, (_, i) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (11 - i), 1));
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    return { month: key, label: d.toLocaleDateString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' }), ...(byMonth.get(key) || emptyTotals()) };
  });
  const year = String(now.getUTCFullYear());
  const ytd = emptyTotals();
  for (const [k, t] of Array.from(byMonth.entries())) {
    if (!k.startsWith(year)) continue;
    ytd.gross += t.gross; ytd.refunded += t.refunded; ytd.fees += t.fees; ytd.net += t.net; ytd.invoices += t.invoices;
    ytd.payg += t.payg; ytd.paygGross += t.paygGross;
  }
  return {
    currency: 'usd',
    allTime,
    thisMonth: byMonth.get(months[11].month) || emptyTotals(),
    lastMonth: byMonth.get(months[10].month) || emptyTotals(),
    yearToDate: ytd,
    months,
    firstMonth: Array.from(byMonth.keys()).sort()[0] || null,
  };
}
