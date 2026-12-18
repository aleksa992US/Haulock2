import { NextResponse } from 'next/server';
import { getServerSupabase } from '@/lib/supabase/server';
import { getServiceSupabase } from '@/lib/supabase/service';
import { analyzePdfForensics, withoutEvidenceImages } from '@/lib/pdf-forensics';
import { monthStart, enforcedPlanId } from '@/lib/plans';
import { resolveTeamContext } from '@/lib/teams';
import { isAdmin } from '@/lib/admin';
import { LOAD_PRICE, PDF_PRICE, pdfTrialStatus, returnCredit, takeCredit } from '@/lib/pdf-credits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const MAX_PDF_BYTES = 15 * 1024 * 1024; // 15 MB

export async function POST(req: Request) {
  const supabase = getServerSupabase();
  if (!supabase) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
  const { data: userData } = await supabase.auth.getUser();
  const user = userData?.user;
  if (!user) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });

  // The file is checked first, so a credit is never taken for an upload
  // that would be refused anyway.
  const form = await req.formData().catch(() => null);
  if (!form) return NextResponse.json({ error: 'Invalid form data' }, { status: 400 });
  const file = form.get('file') as File | null;
  if (!file) return NextResponse.json({ error: 'No file provided' }, { status: 400 });

  const mime = file.type || '';
  if (!/^application\/pdf\b/i.test(mime)) {
    return NextResponse.json({ error: 'Only PDFs can be forensically analyzed — JPG/PNG images have no metadata to inspect.' }, { status: 400 });
  }
  if (file.size > MAX_PDF_BYTES) {
    return NextResponse.json({ error: `File too large (${Math.round(file.size / 1024 / 1024)} MB). Maximum 15 MB.` }, { status: 400 });
  }

  // Who pays for this check (admins bypass):
  //   - paid plans: unlimited (limit null), or within a monthly limit;
  //   - otherwise (Free, limit 0): the account's one free check in its
  //     first month, then one prepaid credit (lib/pdf-credits.ts).
  const svc = getServiceSupabase();
  let creditRowId: number | null = null;
  if (!(await isAdmin(user.email))) {
    const ctx = await resolveTeamContext(user.id, enforcedPlanId(user));
    const plan = ctx.effectivePlan;
    const cap = plan.limits.pdfForensics;
    if (cap != null) {
      if (!svc) return NextResponse.json({ error: 'Service role not configured' }, { status: 500 });
      let covered = false;
      if (cap > 0) {
        let countableIds: string[] = [user.id];
        if (ctx.team) {
          const { data: members } = await svc.from('team_members').select('user_id').eq('team_id', ctx.team.id);
          countableIds = (members || []).map((m: any) => m.user_id);
        }
        const { count } = await svc
          .from('lookups')
          .select('id', { count: 'exact', head: true })
          .in('user_id', countableIds)
          .eq('source', 'forensics')
          .gte('created_at', monthStart().toISOString());
        covered = (count ?? 0) < cap;
      }
      if (!covered) {
        const trial = await pdfTrialStatus(svc, user);
        if (!trial.available) {
          const taken = await takeCredit(svc, user.id);
          if (!taken.ok) {
            return NextResponse.json(
              {
                error: `On ${plan.label}, PDF forensics checks are ${PDF_PRICE} each with a broker lookup, or ${LOAD_PRICE} for a full load (lookup, PDF forensics check, full rate con check and load plan). Or upgrade for unlimited PDF forensics.`,
                code: 'pdf_credits_needed', plan: plan.id, credits: 0,
              },
              { status: 402 },
            );
          }
          creditRowId = taken.rowId;
        }
      }
    }
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  try {
    // The pictures of what's under a cover-up go back to the browser only;
    // the saved copy (history) keeps the text of each finding, not the pictures.
    const result = await analyzePdfForensics(buffer, { evidenceImages: true });

    // Record usage against monthly quota. Reuses the `lookups` table with
    // source='forensics' so usage stats naturally fold into existing counters.
    try {
      await (svc || supabase).from('lookups').insert({
        user_id: user.id,
        query: file.name || 'pdf-forensics',
        name: 'PDF forensic scan',
        mc: null,
        dot: null,
        score: result.score,
        verdict: result.verdict === 'likely_tampered' ? 'high' : result.verdict === 'suspicious' ? 'medium' : 'low',
        source: 'forensics',
        data: { kind: 'forensics', filename: file.name, ...withoutEvidenceImages(result) },
      });
    } catch { /* usage logging non-fatal */ }

    return NextResponse.json({
      kind: 'forensics',
      ...result,
      filename: file.name,
    });
  } catch (err: any) {
    // The check couldn't run, so the credit it took goes back.
    if (svc) await returnCredit(svc, creditRowId).catch(() => null);
    return NextResponse.json(
      { error: err?.message?.includes('encrypted')
          ? 'This PDF is password-protected. Remove the password and try again.'
          : `Couldn't parse this PDF: ${err?.message || 'unknown error'}` },
      { status: 422 },
    );
  }
}
