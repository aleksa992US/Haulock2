import { NextResponse } from 'next/server';
import { JWT } from 'google-auth-library';
import { getServerSupabase } from '@/lib/supabase/server';
import { isAdmin } from '@/lib/admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// Admin-only. Website traffic from Google Analytics 4 (GA4 Data API) for
// Admin → Stats & analytics: visitors per day, where they came from, and the
// most viewed pages.
//
// Setup (env vars, never in code):
//   GA4_PROPERTY_ID   the numeric property ID (GA4 → Admin → Property details)
//   GA4_SERVICE_ACCOUNT_JSON, or GOOGLE_SERVICE_ACCOUNT_JSON if it's already
//                     set: a Google Cloud service account key (JSON or base64).
// The service account's email must be added as a Viewer in GA4 → Admin →
// Property access management, and the "Google Analytics Data API" must be
// enabled in its Google Cloud project.

const CACHE_MS = 15 * 60 * 1000;
const cache = new Map<number, { at: number; body: any }>();

function serviceAccount(): any | null {
  const raw = (process.env.GA4_SERVICE_ACCOUNT_JSON || process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

type Report = { rows?: { dimensionValues?: { value: string }[]; metricValues?: { value: string }[] }[] };
const rowsOf = (r: Report) => (r.rows || []).map((row) => ({
  d: (row.dimensionValues || []).map((v) => v.value),
  m: (row.metricValues || []).map((v) => Number(v.value) || 0),
}));

// GA4 leaves out days with no visits; put them back as zeros so the chart
// has one bar per day. Days are Eastern time, like the rest of the tab.
function fillDays(days: number, rows: { day: string; visitors: number; sessions: number; views: number }[]) {
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' });
  const out = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const k = fmt.format(new Date(Date.now() - i * 86_400_000));
    out.push(byDay.get(k) || { day: k, visitors: 0, sessions: 0, views: 0 });
  }
  return out;
}

export async function GET(req: Request) {
  const supabase = getServerSupabase();
  if (!supabase) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
  const { data: userData } = await supabase.auth.getUser();
  const me = userData?.user;
  if (!me) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  if (!(await isAdmin(me.email))) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  const propertyId = (process.env.GA4_PROPERTY_ID || '').replace(/^properties\//, '').trim();
  const sa = serviceAccount();
  // Not set up: say what's missing. The service account email isn't secret;
  // it's what has to be added in GA4.
  if (!propertyId || !sa?.client_email || !sa?.private_key) {
    return NextResponse.json({
      configured: false,
      missing: [...(!propertyId ? ['GA4_PROPERTY_ID'] : []), ...(!sa?.client_email || !sa?.private_key ? ['GA4_SERVICE_ACCOUNT_JSON'] : [])],
      serviceAccountEmail: sa?.client_email || null,
    });
  }

  const asked = Number(new URL(req.url).searchParams.get('days'));
  const days = [7, 30, 90].includes(asked) ? asked : 30;
  const fresh = new URL(req.url).searchParams.get('fresh') === '1';
  const hit = cache.get(days);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return NextResponse.json({ ...hit.body, cached: true });

  const range = [{ startDate: `${days - 1}daysAgo`, endDate: 'today' }];
  const request = (body: any) => ({ dateRanges: range, ...body });
  try {
    const jwt = new JWT({ email: sa.client_email, key: sa.private_key, scopes: ['https://www.googleapis.com/auth/analytics.readonly'] });
    const res = await jwt.request<{ reports?: Report[] }>({
      url: `https://analyticsdata.googleapis.com/v1beta/properties/${encodeURIComponent(propertyId)}:batchRunReports`,
      method: 'POST',
      data: {
        requests: [
          request({ dimensions: [{ name: 'date' }], metrics: [{ name: 'activeUsers' }, { name: 'sessions' }, { name: 'screenPageViews' }], orderBys: [{ dimension: { dimensionName: 'date' } }] }),
          request({ metrics: [{ name: 'activeUsers' }, { name: 'newUsers' }, { name: 'sessions' }, { name: 'screenPageViews' }, { name: 'engagementRate' }] }),
          request({ dimensions: [{ name: 'sessionSourceMedium' }], metrics: [{ name: 'sessions' }, { name: 'activeUsers' }], orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: 10 }),
          request({ dimensions: [{ name: 'pagePath' }], metrics: [{ name: 'screenPageViews' }, { name: 'activeUsers' }], orderBys: [{ metric: { metricName: 'screenPageViews' }, desc: true }], limit: 10 }),
          request({ dimensions: [{ name: 'deviceCategory' }], metrics: [{ name: 'activeUsers' }], orderBys: [{ metric: { metricName: 'activeUsers' }, desc: true }] }),
        ],
      },
    });
    const [daily, totals, sources, pages, devices] = (res.data.reports || []).map(rowsOf);
    const t = totals?.[0]?.m || [];
    const body = {
      configured: true,
      days,
      daily: fillDays(days, (daily || []).map((r) => ({ day: `${r.d[0].slice(0, 4)}-${r.d[0].slice(4, 6)}-${r.d[0].slice(6, 8)}`, visitors: r.m[0], sessions: r.m[1], views: r.m[2] }))),
      total: { visitors: t[0] || 0, newVisitors: t[1] || 0, sessions: t[2] || 0, views: t[3] || 0, engagementRate: t[4] || 0 },
      sources: (sources || []).map((r) => ({ source: r.d[0], sessions: r.m[0], visitors: r.m[1] })),
      pages: (pages || []).map((r) => ({ path: r.d[0], views: r.m[0], visitors: r.m[1] })),
      devices: (devices || []).map((r) => ({ device: r.d[0], visitors: r.m[0] })),
      computedAt: new Date().toISOString(),
    };
    cache.set(days, { at: Date.now(), body });
    return NextResponse.json(body);
  } catch (e: any) {
    const msg = e?.response?.data?.error?.message || e?.message || 'Google Analytics request failed';
    return NextResponse.json({ configured: true, error: msg, serviceAccountEmail: sa.client_email }, { status: 502 });
  }
}
