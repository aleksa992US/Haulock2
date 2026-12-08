import { COI_CHECK_ON, REPORTS_ON } from './features';

export type PlanId = 'free' | 'carrier' | 'team' | 'fleet';

export type PlanLimits = {
  fmcsaLookups: number | null; // null = unlimited
  rateConScans: number | null;
  // AI insurance-certificate (COI) checks against FMCSA filings.
  coiChecks: number | null;
  pdfForensics: number | null;
  // Load planner: new loads planned per month (re-planning the same pickup →
  // delivery within 24 hours doesn't count again).
  loadPlans: number | null;
  watchlist: number | null;
  users: number;
};

export type Plan = {
  id: PlanId;
  label: string;
  price: string;          // display monthly
  priceNum: number;       // monthly, in dollars
  priceAnnual: string;    // display annual total
  priceAnnualNum: number; // annual, in dollars
  desc: string;
  limits: PlanLimits;
  features: string[];
  popular?: boolean;
};

// COI lines appear on the pricing cards only once the feature launches.
const coi = (line: string): string[] => (COI_CHECK_ON ? [line] : []);

export const PLANS: Record<PlanId, Plan> = {
  free: {
    // Plan id stays 'free' (existing accounts, Stripe and the database use
    // it); customers see it as "Pay as you go" (lib/pdf-credits.ts).
    id: 'free',
    label: 'Pay as you go',
    price: '$0',
    priceNum: 0,
    priceAnnual: '$0',
    priceAnnualNum: 0,
    desc: 'No subscription. Try it free, then $2.99 a PDF forensics check or $4.99 a full load.',
    // All 0: nothing monthly. New accounts get 1 lookup, 1 PDF forensics check,
    // 1 full rate con check and 1 load plan in their first 30 days; then they
    // buy PDF forensics checks (each with a lookup) or full loads (1 of each),
    // and the rest needs a paid plan.
    limits: { fmcsaLookups: 0, rateConScans: 0, coiChecks: 0, pdfForensics: 0, loadPlans: 0, watchlist: 0, users: 1 },
    features: [
      'Try free for 30 days: 1 broker / carrier lookup, 1 PDF forensics check, 1 full rate con check and 1 load plan',
      'PDF forensics check: $2.99, with 1 broker / carrier lookup ($2.60 each from 5, $2.30 from 10)',
      'Full load: $4.99, with 1 lookup, 1 PDF forensics check, 1 full rate con check and 1 load plan ($3.99 each from 10)',
      'Credits never expire',
      'Web reputation scan across 50+ trusted sources',
      'No watchlist or COI checks (paid plans)',
    ],
  },
  carrier: {
    id: 'carrier',
    label: 'Carrier',
    price: '$49',
    priceNum: 49,
    priceAnnual: '$490',
    priceAnnualNum: 490,
    desc: 'For owner-operators and 1-truck carriers.',
    popular: true,
    limits: { fmcsaLookups: null, rateConScans: 15, coiChecks: 25, pdfForensics: null, loadPlans: null, watchlist: 25, users: 1 },
    features: [
      'Unlimited broker / carrier lookups',
      '15 full rate con checks / month: drop the rate con, we read it, check the broker and check it for edits',
      ...coi('25 COI checks / month'),
      'Unlimited PDF forensics',
      'Unlimited load planner: truck routes, empty miles, fuel & profit',
      'Up to 25 watchlist entries',
      'Full risk reports',
      'Email & in-app alerts',
      'Daily monitoring of your own FMCSA record, inspections & crashes',
      ...(REPORTS_ON ? ['Report alerts: an email when a report is filed about your company or one you watch'] : []),
      'See how often your company is checked (counts, never who)',
      'API access',
      '1 user · 1 computer + 1 phone',
    ],
  },
  team: {
    id: 'team',
    label: 'Team',
    price: '$99',
    priceNum: 99,
    priceAnnual: '$990',
    priceAnnualNum: 990,
    desc: 'For small fleets and dispatchers (2–9 trucks).',
    limits: { fmcsaLookups: null, rateConScans: 75, coiChecks: 150, pdfForensics: null, loadPlans: null, watchlist: 100, users: 3 },
    features: [
      'Everything in Carrier',
      '75 full rate con checks / month',
      ...coi('150 COI checks / month'),
      'Unlimited PDF forensics',
      'Up to 100 watchlist entries',
      '3 users (shared quota), each on 1 computer + 1 phone',
    ],
  },
  fleet: {
    id: 'fleet',
    label: 'Fleet',
    price: '$249',
    priceNum: 249,
    priceAnnual: '$2,490',
    priceAnnualNum: 2490,
    desc: 'For growing carriers and brokerages (10+ trucks).',
    limits: { fmcsaLookups: null, rateConScans: 500, coiChecks: null, pdfForensics: null, loadPlans: null, watchlist: null, users: 10 },
    features: [
      'Everything in Team',
      '500 full rate con checks / month',
      ...coi('Unlimited COI checks'),
      'Unlimited PDF forensics',
      'Unlimited watchlist entries',
      '10 users, each on 1 computer + 1 phone',
    ],
  },
};

export function getPlan(id?: string | null): Plan {
  const norm = (id || '').toLowerCase() as PlanId;
  return PLANS[norm] || PLANS.free;
}

export function monthStart(now: Date = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

export function formatLimit(n: number | null): string {
  return n == null ? 'Unlimited' : n.toLocaleString();
}

// The plan the server enforces for a user (before team plans, which
// resolveTeamContext applies). It lives in app_metadata, which only the
// server can write. user_metadata.plan is editable by the user from the
// browser, so it is kept for display only and never trusted.
export function enforcedPlanId(user: { app_metadata?: any } | null | undefined): string {
  const p = user?.app_metadata?.plan;
  return typeof p === 'string' && p ? p : 'free';
}
