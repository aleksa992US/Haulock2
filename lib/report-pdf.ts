// Builds a branded Haulock PDF report from a carrier verification result.
// Used by /api/report/pdf (download) and /api/report/email (attachment).
//
// The PDF follows the report page (CarrierReport in components/Haulock.tsx)
// section by section, in the same order, so a downloaded or emailed report
// carries everything the page shows. When a panel is added to the page, add
// it here too.

import { PDFDocument, StandardFonts, rgb, PDFFont, PDFPage } from 'pdf-lib';
import { promises as fs } from 'fs';
import path from 'path';
import { carrierAuthorityLabel, recommendationFor } from './recommendation';
import { fetchSafetyActivity, type InspectionEvent, type SafetyActivity } from './fmcsa-inspections';
import { getCarrierHistory, type CarrierSnapshotRow } from './carrier-snapshots';

// Standard PDF fonts only cover basic Latin (WinAnsi); swap typographic
// punctuation, and replace anything else they can't encode — pdf-lib throws
// on it, e.g. the Cyrillic letters in a look-alike domain flag.
function pdfSafe(t: string): string {
  return t.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2013\u2014]/g, '-').replace(/\u2026/g, '...')
    .replace(/\u2192/g, '->').replace(/\u2190/g, '<-')
    .replace(/[^\n\t\x20-\x7E\xA0-\xFF\u20AC\u2022\u2122]/g, '?');
}

// Every string in the report, made drawable.
function pdfSafeDeep<T>(v: T): T {
  if (typeof v === 'string') return pdfSafe(v) as unknown as T;
  if (Array.isArray(v)) return v.map(pdfSafeDeep) as unknown as T;
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(Object.entries(v as any).map(([k, x]) => [k, pdfSafeDeep(x)])) as T;
  }
  return v;
}

// WinAnsi characters outside Latin-1 that the standard fonts can draw.
const WINANSI_EXTRA = '\u20AC\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u017D\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u017E\u0178';

// Last guard before any text is drawn: one line, and only characters the
// standard fonts can encode.
function drawable(t: unknown): string {
  return String(t ?? '')
    .replace(/\u2192/g, '->')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, (c) => (WINANSI_EXTRA.includes(c) ? c : '?'));
}

// Brand palette — keep in sync with app/globals.css and Haulock.tsx.
type Color = ReturnType<typeof rgb>;
const NAVY = rgb(0.043, 0.118, 0.247);          // #0B1E3F
const ORANGE = rgb(1.0, 0.42, 0.208);            // #FF6B35
const GREEN = rgb(0.086, 0.639, 0.290);          // #16A34A
const AMBER = rgb(0.961, 0.620, 0.043);          // #F59E0B
const AMBER_DARK = rgb(0.706, 0.325, 0.035);     // #B45309
const RED = rgb(0.863, 0.149, 0.149);            // #DC2626
const CREAM = rgb(0.961, 0.953, 0.933);          // #F5F3EE
const GREEN_BG = rgb(0.91, 0.965, 0.925);
const AMBER_BG = rgb(0.996, 0.957, 0.886);
const RED_BG = rgb(0.988, 0.918, 0.918);
const GREY_BG = rgb(0.925, 0.93, 0.945);
const BORDER = rgb(0.85, 0.85, 0.88);
const MUTED = rgb(0.45, 0.48, 0.55);
const FAINT = rgb(0.68, 0.7, 0.75);
const WHITE = rgb(1, 1, 1);

// good = green, warn = red, caution = amber, muted = grey, none = navy.
type Tone = 'good' | 'warn' | 'caution' | 'muted' | undefined;
const toneFg = (t: Tone): Color => (t === 'good' ? GREEN : t === 'warn' ? RED : t === 'caution' ? AMBER_DARK : t === 'muted' ? MUTED : NAVY);
const toneBg = (t: Tone): Color => (t === 'good' ? GREEN_BG : t === 'warn' ? RED_BG : t === 'caution' ? AMBER_BG : GREY_BG);

const PAGE_W = 612; // 8.5"
const PAGE_H = 792; // 11"
const MARGIN_X = 48;
const CONTENT_W = PAGE_W - MARGIN_X * 2;
const TOP_Y = PAGE_H - 48;
const BOTTOM_Y = 66; // the footer sits below this

type Carrier = any;

export async function buildReportPdf(input: Carrier): Promise<Uint8Array> {
  const report = pdfSafeDeep(input);
  // Two panels on the report page load separately, so the saved report
  // doesn't carry them: the 24-month inspections & crashes, and the identity
  // history. Fetch both here. A slow or failed inspections fetch is stated
  // in the PDF; a missing history is left out, as the page does.
  const dot = report.dot ? String(report.dot) : '';
  const mc = report.mc ? String(report.mc) : '';
  const [activityRaw, historyRaw] = await Promise.all([
    dot ? withTimeout(fetchSafetyActivity(dot).catch(() => null), 10_000) : Promise.resolve(null),
    dot || mc
      ? withTimeout(getCarrierHistory(dot ? { dot, limit: 25 } : { mc, limit: 25 }).catch(() => [] as CarrierSnapshotRow[]), 6_000)
      : Promise.resolve([] as CarrierSnapshotRow[]),
  ]);
  const activity = activityRaw ? pdfSafeDeep(activityRaw) : null;
  const history = pdfSafeDeep(historyRaw || []);

  const pdf = await PDFDocument.create();
  pdf.setTitle(`Haulock Risk Report — ${report.name || 'Carrier'}`);
  pdf.setAuthor('Haulock');
  pdf.setProducer('Haulock');
  pdf.setCreator('haulock.com');
  pdf.setCreationDate(new Date());

  const helv = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const obl = await pdf.embedFont(StandardFonts.HelveticaOblique);

  // Embed the wordmark if present; fall back to text otherwise.
  let logoImg: any = null;
  try {
    const bytes = await fs.readFile(path.join(process.cwd(), 'public', 'haulock-logo.png'));
    logoImg = await pdf.embedPng(bytes);
  } catch { /* fall back to text wordmark */ }

  // Pictures of what sits under a cover-up on a scanned rate con. They are
  // embedded here because the draw functions below are synchronous. The
  // report is posted by the browser, so only small PNGs are accepted.
  const evidenceImgs: any[] = [];
  const evidence: any[] = Array.isArray(report.pdfCheck?.evidence) ? report.pdfCheck.evidence.slice(0, 4) : [];
  for (const e of evidence) {
    let img: any = null;
    const m = typeof e?.image === 'string' && e.image.length < 600_000 ? /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(e.image) : null;
    if (m) {
      try {
        const emb = await pdf.embedPng(Buffer.from(m[1], 'base64'));
        if (emb.width > 0 && emb.height > 0 && emb.width * emb.height <= 2_000_000) img = emb;
      } catch { /* show the text instead */ }
    }
    evidenceImgs.push(img);
  }

  const ctx: DrawCtx = { pdf, helv, bold, obl, logoImg, page: pdf.addPage([PAGE_W, PAGE_H]), y: TOP_Y };

  drawHeader(ctx, report);
  drawDataSourceNote(ctx, report);
  drawHero(ctx, report);
  drawConfirmWho(ctx, report);
  drawScoreBreakdown(ctx, report);
  drawSources(ctx, report);
  drawIdentity(ctx, report);
  drawFmcsa(ctx, report);
  drawInsuranceFilings(ctx, report);
  drawAuthorityHistory(ctx, report);
  drawMotus(ctx, report);
  drawOperations(ctx, report);
  drawWebPresence(ctx, report);
  drawAddressCheck(ctx, report);
  drawReputation(ctx, report);
  drawRateCon(ctx, report);
  drawPdfCheck(ctx, report, evidenceImgs);
  drawEmailDomain(ctx, report);
  drawCrossRefs(ctx, report);
  drawSms(ctx, report);
  drawSafetyActivity(ctx, report, activity);
  drawArchive(ctx, report);
  drawIdentityHistory(ctx, history);
  drawRedFlags(ctx, report);

  const footerId = [report.name, report.mc ? `MC-${report.mc}` : null, report.dot ? `DOT-${report.dot}` : null].filter(Boolean).join(' · ');
  const total = pdf.getPageCount();
  for (let i = 0; i < total; i++) drawFooter(pdf.getPage(i), helv, i + 1, total, footerId);

  return pdf.save();
}

export function reportPdfFilename(report: Carrier): string {
  const id = (report.mc || report.dot || report.name || 'carrier').toString();
  return `haulock-report-${slug(id)}.pdf`;
}

// ----- layout primitives ---------------------------------------------------

type DrawCtx = {
  pdf: PDFDocument;
  helv: PDFFont;
  bold: PDFFont;
  obl: PDFFont;
  logoImg: any;
  page: PDFPage;
  y: number;
};

function newPage(ctx: DrawCtx) {
  ctx.page = ctx.pdf.addPage([PAGE_W, PAGE_H]);
  ctx.y = TOP_Y;
}

function ensureSpace(ctx: DrawCtx, needed: number) {
  if (ctx.y - needed < BOTTOM_Y) newPage(ctx);
}

function put(page: PDFPage, text: string, x: number, y: number, size: number, font: PDFFont, color: Color) {
  page.drawText(drawable(text), { x, y, size, font, color });
}

function widthOf(font: PDFFont, text: string, size: number): number {
  return font.widthOfTextAtSize(drawable(text), size);
}

function putRight(page: PDFPage, text: string, rightX: number, y: number, size: number, font: PDFFont, color: Color) {
  put(page, text, rightX - widthOf(font, text, size), y, size, font, color);
}

function putCenter(page: PDFPage, text: string, cx: number, y: number, size: number, font: PDFFont, color: Color) {
  put(page, text, cx - widthOf(font, text, size) / 2, y, size, font, color);
}

// Shorten to fit a width, with a trailing "...".
function fit(font: PDFFont, text: string, size: number, maxW: number): string {
  let s = drawable(text);
  if (font.widthOfTextAtSize(s, size) <= maxW) return s;
  while (s.length > 1 && font.widthOfTextAtSize(`${s}...`, size) > maxW) s = s.slice(0, -1);
  return `${s.trimEnd()}...`;
}

// Word-wrap to a width. A word wider than the line (a URL) is split.
function wrap(text: unknown, font: PDFFont, size: number, maxW: number): string[] {
  const words = drawable(text).split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = '';
  for (let w of words) {
    while (font.widthOfTextAtSize(w, size) > maxW && w.length > 1) {
      if (cur) { lines.push(cur); cur = ''; }
      let n = w.length - 1;
      while (n > 1 && font.widthOfTextAtSize(w.slice(0, n), size) > maxW) n--;
      lines.push(w.slice(0, n));
      w = w.slice(n);
    }
    const trial = cur ? `${cur} ${w}` : w;
    if (cur && font.widthOfTextAtSize(trial, size) > maxW) { lines.push(cur); cur = w; } else cur = trial;
  }
  if (cur) lines.push(cur);
  return lines;
}

// A section heading with a rule; optional status on the right and an
// explanation underneath. `keep` keeps the heading with the content after it.
function section(ctx: DrawCtx, title: string, opts: { sub?: string; right?: string; rightTone?: Tone; keep?: number } = {}) {
  ensureSpace(ctx, 34 + (opts.keep ?? 60));
  ctx.y -= 10;
  const head = title.toUpperCase();
  put(ctx.page, head, MARGIN_X, ctx.y - 11, 10, ctx.bold, NAVY);
  if (opts.right) {
    const maxW = CONTENT_W - widthOf(ctx.bold, head, 10) - 16;
    putRight(ctx.page, fit(ctx.bold, opts.right, 8, maxW), PAGE_W - MARGIN_X, ctx.y - 10.5, 8, ctx.bold, toneFg(opts.rightTone ?? 'muted'));
  }
  ctx.page.drawLine({ start: { x: MARGIN_X, y: ctx.y - 17 }, end: { x: PAGE_W - MARGIN_X, y: ctx.y - 17 }, thickness: 0.75, color: BORDER });
  ctx.y -= 25;
  if (opts.sub) para(ctx, opts.sub, { size: 8.5, after: 6 });
}

function subheading(ctx: DrawCtx, text: string, right?: string, rightTone?: Tone) {
  ensureSpace(ctx, 70); // room for the heading and the first row under it
  ctx.y -= 4;
  const head = text.toUpperCase();
  put(ctx.page, head, MARGIN_X, ctx.y - 7, 7.5, ctx.bold, MUTED);
  if (right) {
    const maxW = CONTENT_W - widthOf(ctx.bold, head, 7.5) - 12;
    putRight(ctx.page, fit(ctx.helv, right, 7.5, maxW), PAGE_W - MARGIN_X, ctx.y - 7, 7.5, rightTone ? ctx.bold : ctx.helv, toneFg(rightTone ?? 'muted'));
  }
  ctx.y -= 14;
}

function para(ctx: DrawCtx, text: string | null | undefined, o: { size?: number; font?: PDFFont; color?: Color; after?: number } = {}) {
  if (!text) return;
  const size = o.size ?? 9;
  const font = o.font ?? ctx.helv;
  const lh = size * 1.32;
  for (const ln of wrap(text, font, size, CONTENT_W)) {
    ensureSpace(ctx, lh);
    put(ctx.page, ln, MARGIN_X, ctx.y - size * 0.85, size, font, o.color ?? MUTED);
    ctx.y -= lh;
  }
  ctx.y -= o.after ?? 4;
}

// A tinted box with an optional small label and wrapped text.
function drawNote(ctx: DrawCtx, label: string | null, text: string, bg: Color = CREAM) {
  const lines = wrap(text, ctx.helv, 9, CONTENT_W - 20);
  const h = (label ? 23 : 10) + lines.length * 12;
  ensureSpace(ctx, h + 8);
  const top = ctx.y;
  ctx.page.drawRectangle({ x: MARGIN_X, y: top - h, width: CONTENT_W, height: h, color: bg });
  let y = top - 9;
  if (label) {
    put(ctx.page, label.toUpperCase(), MARGIN_X + 10, top - 12, 7, ctx.bold, MUTED);
    y = top - 16;
  }
  for (const ln of lines) {
    put(ctx.page, ln, MARGIN_X + 10, y - 7.5, 9, ctx.helv, NAVY);
    y -= 12;
  }
  ctx.y -= h + 8;
}

// Small tinted labels that flow left to right.
type Chip = { text: string; tone?: Tone };
function chips(ctx: DrawCtx, list: Array<Chip | null | undefined | false | '' | 0>) {
  const items = list.filter(Boolean) as Chip[];
  if (!items.length) return;
  const size = 7.5, padX = 6, h = 14, gap = 4;
  ensureSpace(ctx, h + 6);
  let x = MARGIN_X;
  for (const c of items) {
    const text = fit(ctx.bold, c.text, size, CONTENT_W - padX * 2);
    const w = widthOf(ctx.bold, text, size) + padX * 2;
    if (x > MARGIN_X && x + w > PAGE_W - MARGIN_X) {
      x = MARGIN_X;
      ctx.y -= h + gap;
      ensureSpace(ctx, h + 6);
    }
    ctx.page.drawRectangle({ x, y: ctx.y - h, width: w, height: h, color: toneBg(c.tone) });
    put(ctx.page, text, x + padX, ctx.y - h + 4.4, size, ctx.bold, toneFg(c.tone));
    x += w + gap;
  }
  ctx.y -= h + 8;
}

// Label/value boxes in columns, like the report page's detail panels.
type Cell = {
  label: string;
  value: string;
  sub?: string | Array<string | null | undefined | false | 0>;
  tone?: Tone;
  subTone?: Tone;
  bar?: Color;
  bg?: Color;
};
function grid(ctx: DrawCtx, cells: Array<Cell | null | undefined | false | 0 | ''>, cols = 2, opts: { valueSize?: number } = {}) {
  const list = cells.filter(Boolean) as Cell[];
  if (!list.length) return;
  const gap = 6, pad = 7;
  const vs = opts.valueSize ?? 9.5;
  const vlh = vs * 1.27;
  const w = (CONTENT_W - gap * (cols - 1)) / cols;
  for (let i = 0; i < list.length; i += cols) {
    const row = list.slice(i, i + cols).map((c) => {
      const inner = w - pad * 2 - (c.bar ? 4 : 0);
      const subs = (Array.isArray(c.sub) ? c.sub : [c.sub]).filter(Boolean) as string[];
      return {
        c,
        label: wrap(c.label.toUpperCase(), ctx.bold, 6.5, inner),
        value: wrap(c.value || '—', ctx.bold, vs, inner),
        sub: subs.flatMap((s) => wrap(s, ctx.helv, 7.5, inner)),
      };
    });
    const heightOf = (r: (typeof row)[number]) =>
      pad + r.label.length * 8.5 + 2 + r.value.length * vlh + (r.sub.length ? 1 + r.sub.length * 9.5 : 0) + pad - 2;
    const rowH = Math.max(...row.map(heightOf));
    ensureSpace(ctx, rowH + gap);
    const top = ctx.y;
    row.forEach((r, j) => {
      const x = MARGIN_X + j * (w + gap);
      ctx.page.drawRectangle({ x, y: top - rowH, width: w, height: rowH, color: r.c.bg ?? CREAM });
      if (r.c.bar) ctx.page.drawRectangle({ x, y: top - rowH, width: 3, height: rowH, color: r.c.bar });
      const tx = x + pad + (r.c.bar ? 4 : 0);
      let cy = top - pad;
      for (const ln of r.label) { put(ctx.page, ln, tx, cy - 5.6, 6.5, ctx.bold, MUTED); cy -= 8.5; }
      cy -= 2;
      for (const ln of r.value) { put(ctx.page, ln, tx, cy - vs * 0.88, vs, ctx.bold, toneFg(r.c.tone)); cy -= vlh; }
      if (r.sub.length) cy -= 1;
      for (const ln of r.sub) { put(ctx.page, ln, tx, cy - 6.8, 7.5, ctx.helv, r.c.subTone ? toneFg(r.c.subTone) : MUTED); cy -= 9.5; }
    });
    ctx.y -= rowH + gap;
  }
  ctx.y -= 2;
}

// One line item: optional colored dot and date on the left, a title with
// lines under it, and a status on the right.
type SubLine = string | { text: string; tone?: Tone } | null | undefined | false | 0 | '';
type Entry = {
  date?: string;
  title: string;
  regular?: boolean;
  sub?: SubLine[];
  right?: string;
  rightTone?: Tone;
  dot?: Color;
  strike?: boolean;
};
function entries(ctx: DrawCtx, list: Entry[]) {
  if (!list.length) return;
  const dotW = list.some((e) => e.dot) ? 11 : 0;
  const dateW = list.some((e) => e.date) ? 70 : 0;
  for (const e of list) {
    const right = e.right ? fit(ctx.bold, e.right, 7.5, 190) : '';
    const rightW = right ? widthOf(ctx.bold, right, 7.5) + 12 : 0;
    const x = MARGIN_X + dotW + dateW;
    const w = CONTENT_W - dotW - dateW - rightW;
    const tFont = e.regular ? ctx.helv : ctx.bold;
    const title = wrap(e.title || '—', tFont, 9, w);
    const subs = (e.sub || []).filter(Boolean).flatMap((s) => {
      const text = typeof s === 'string' ? s : (s as any).text;
      const tone = typeof s === 'string' ? undefined : (s as any).tone as Tone;
      return wrap(text, ctx.helv, 8, w).map((ln) => ({ ln, tone }));
    });
    const h = 5 + title.length * 11.5 + subs.length * 10 + 5;
    ensureSpace(ctx, h);
    const top = ctx.y;
    if (e.dot) ctx.page.drawCircle({ x: MARGIN_X + 3, y: top - 10.5, size: 2.6, color: e.dot });
    if (e.date) put(ctx.page, e.date, MARGIN_X + dotW, top - 13, 8, ctx.helv, MUTED);
    let cy = top - 5;
    for (const ln of title) {
      put(ctx.page, ln, x, cy - 8, 9, tFont, e.strike ? MUTED : NAVY);
      if (e.strike) {
        ctx.page.drawLine({ start: { x, y: cy - 5 }, end: { x: x + widthOf(tFont, ln, 9), y: cy - 5 }, thickness: 0.6, color: MUTED });
      }
      cy -= 11.5;
    }
    for (const s of subs) { put(ctx.page, s.ln, x, cy - 7.2, 8, ctx.helv, s.tone ? toneFg(s.tone) : MUTED); cy -= 10; }
    if (right) putRight(ctx.page, right, PAGE_W - MARGIN_X, top - 13, 7.5, ctx.bold, toneFg(e.rightTone ?? 'muted'));
    ctx.page.drawLine({ start: { x: MARGIN_X, y: top - h }, end: { x: PAGE_W - MARGIN_X, y: top - h }, thickness: 0.4, color: BORDER });
    ctx.y -= h;
  }
  ctx.y -= 6;
}

// A table with wrapped cells; the header repeats after a page break.
type TableCell = string | { text: string; tone?: Tone };
function table(ctx: DrawCtx, headers: string[], body: TableCell[][], fractions: number[]) {
  const widths = fractions.map((f) => f * CONTENT_W);
  const pad = 4;
  const header = () => {
    ensureSpace(ctx, 40);
    let x = MARGIN_X;
    headers.forEach((h, i) => {
      put(ctx.page, fit(ctx.bold, h.toUpperCase(), 6.5, widths[i] - pad * 2), x + pad, ctx.y - 7, 6.5, ctx.bold, MUTED);
      x += widths[i];
    });
    ctx.y -= 11;
    ctx.page.drawLine({ start: { x: MARGIN_X, y: ctx.y }, end: { x: PAGE_W - MARGIN_X, y: ctx.y }, thickness: 0.4, color: BORDER });
  };
  header();
  for (const row of body) {
    const cells = row.map((c, i) => {
      const text = typeof c === 'string' ? c : c.text;
      const tone = typeof c === 'string' ? undefined : c.tone;
      const font = i === 1 ? ctx.bold : ctx.helv;
      return { lines: wrap(text || '—', font, 8.5, widths[i] - pad * 2), font, color: tone ? toneFg(tone) : i === 0 ? MUTED : i === 1 ? NAVY : MUTED };
    });
    const h = Math.max(...cells.map((c) => c.lines.length)) * 11 + 8;
    if (ctx.y - h < BOTTOM_Y) { newPage(ctx); header(); }
    let x = MARGIN_X;
    cells.forEach((c, i) => {
      let cy = ctx.y - 4;
      for (const ln of c.lines) { put(ctx.page, ln, x + pad, cy - 7.5, 8.5, c.font, c.color); cy -= 11; }
      x += widths[i];
    });
    ctx.y -= h;
    ctx.page.drawLine({ start: { x: MARGIN_X, y: ctx.y }, end: { x: PAGE_W - MARGIN_X, y: ctx.y }, thickness: 0.4, color: BORDER });
  }
  ctx.y -= 8;
}

function drawFooter(page: PDFPage, helv: PDFFont, pageNum: number, total: number, id: string) {
  const y = 36;
  page.drawLine({ start: { x: MARGIN_X, y: y + 14 }, end: { x: PAGE_W - MARGIN_X, y: y + 14 }, thickness: 0.5, color: BORDER });
  const left = `Generated by Haulock · haulock.com · ${fmtDay(new Date().toISOString())}`;
  put(page, left, MARGIN_X, y, 8, helv, MUTED);
  const pageLabel = `Page ${pageNum} of ${total}`;
  putRight(page, pageLabel, PAGE_W - MARGIN_X, y, 8, helv, MUTED);
  if (id) {
    const room = CONTENT_W - widthOf(helv, left, 8) - widthOf(helv, pageLabel, 8) - 40;
    if (room > 40) putCenter(page, fit(helv, id, 8, room), MARGIN_X + widthOf(helv, left, 8) + 20 + room / 2, y, 8, helv, MUTED);
  }
}

// ----- header, score and verdict -------------------------------------------

function verdictOf(r: Carrier): 'high' | 'medium' | 'low' {
  const score = typeof r.score === 'number' ? r.score : 0;
  return r.verdict === 'high' || r.verdict === 'medium' || r.verdict === 'low'
    ? r.verdict
    : score >= 61 ? 'high' : score >= 31 ? 'medium' : 'low';
}

function drawHeader(ctx: DrawCtx, r: Carrier) {
  if (ctx.logoImg) {
    const logoH = 22;
    const logoW = logoH * (ctx.logoImg.width / ctx.logoImg.height);
    ctx.page.drawImage(ctx.logoImg, { x: MARGIN_X, y: ctx.y - logoH, width: logoW, height: logoH });
  } else {
    put(ctx.page, 'HAULOCK', MARGIN_X, ctx.y - 16, 18, ctx.bold, NAVY);
  }
  // fetchedAt is when the FMCSA data was read: the scan time for a live
  // lookup, the copy's own date for a cached or archived one.
  const asOf = r.fetchedAt ? `Data as of ${fmtDay(r.fetchedAt)}` : fmtDay(new Date().toISOString());
  putRight(ctx.page, asOf, PAGE_W - MARGIN_X, ctx.y - 6, 9, ctx.helv, MUTED);
  putRight(ctx.page, 'haulock.com', PAGE_W - MARGIN_X, ctx.y - 18, 9, ctx.bold, NAVY);
  ctx.y -= 36;
  ctx.page.drawLine({ start: { x: MARGIN_X, y: ctx.y }, end: { x: PAGE_W - MARGIN_X, y: ctx.y }, thickness: 0.5, color: BORDER });
  ctx.y -= 22;

  put(ctx.page, 'Risk Report', MARGIN_X, ctx.y - 18, 22, ctx.bold, NAVY);
  const idLine = [r.mc ? `MC-${r.mc}` : null, r.dot ? `DOT-${r.dot}` : null].filter(Boolean).join(' · ');
  if (idLine) putRight(ctx.page, idLine, PAGE_W - MARGIN_X, ctx.y - 10, 10, ctx.helv, MUTED);
  ctx.y -= 26;

  const badge = entityLabel(r);
  const badgeW = widthOf(ctx.bold, badge.label, 8) + 16;
  put(ctx.page, fit(ctx.bold, r.name || 'Unknown carrier', 16, CONTENT_W - badgeW - 12), MARGIN_X, ctx.y - 16, 16, ctx.bold, NAVY);
  ctx.page.drawRectangle({ x: PAGE_W - MARGIN_X - badgeW, y: ctx.y - 17, width: badgeW, height: 14, color: badge.color });
  put(ctx.page, badge.label, PAGE_W - MARGIN_X - badgeW + 8, ctx.y - 12, 8, ctx.bold, WHITE);
  ctx.y -= 26;
  // How the search matched, so a differently-named company is obvious.
  const id = r.mc ? `MC-${r.mc}` : r.dot ? `DOT-${r.dot}` : '';
  const typed = String(r.searchedFor || '').trim();
  if (r.matchedBy === 'name' || r.matchedBy === 'name-choice') {
    const sameName = typed && r.name && typed.toLowerCase() === String(r.name).toLowerCase();
    para(ctx, `${typed && !sameName ? `You searched "${typed}" -> ` : ''}matched ${r.name}${id ? ` (${id})` : ''} ${r.matchedBy === 'name-choice' ? 'from the list you picked' : 'by name'}.${typed && !sameName ? ' Make sure this is the company on your rate con.' : ''}`, { size: 8.5 });
  } else if (r.matchedBy === 'mc' || r.matchedBy === 'dot') {
    para(ctx, `Found by ${r.matchedBy === 'mc' ? 'MC' : 'USDOT'} number.`, { size: 8.5 });
  }
}

function entityLabel(r: Carrier): { label: string; color: Color } {
  const isCarrier = r.commonAuthority === 'Active' || r.contractAuthority === 'Active';
  const isBroker = r.brokerAuthority === 'Active';
  if (isCarrier && isBroker) return { label: 'CARRIER + BROKER', color: NAVY };
  if (isBroker) return { label: 'BROKER', color: ORANGE };
  if (isCarrier) return { label: 'CARRIER', color: NAVY };
  return { label: 'NO AUTHORITY', color: RED };
}

// Same wording as the report page's banner when FMCSA's live service
// didn't answer and an older copy was used.
function drawDataSourceNote(ctx: DrawCtx, r: Carrier) {
  const src = r.dataSource;
  if (!src || src === 'fmcsa-live') return;
  const what = src === 'socrata' ? "FMCSA's daily public data file"
    : src === 'cache' ? "Haulock's saved copy of FMCSA data"
    : "FMCSA's archive, which can be years old";
  drawNote(ctx, 'Data source', `FMCSA's live service didn't answer, so this report uses ${what}${r.dataAsOf ? ` from ${fmtDay(r.dataAsOf)}` : ''}.`, AMBER_BG);
}

function drawHero(ctx: DrawCtx, r: Carrier) {
  const score = typeof r.score === 'number' ? r.score : 0;
  const v = verdictOf(r);
  const verdictText = v === 'high' ? 'HIGH RISK' : v === 'medium' ? 'CAUTION' : 'LOW RISK';
  const vColor = v === 'high' ? RED : v === 'medium' ? AMBER : GREEN;
  // Same role-aware advice as the report page (carrier vs broker).
  const rec = recommendationFor(r, v);
  const rx = MARGIN_X + 162;
  const rw = PAGE_W - MARGIN_X - 14 - rx;
  const head = wrap(rec.headline, ctx.bold, 13, rw);
  const detail = wrap(rec.detail, ctx.helv, 9, rw);
  const heroH = Math.max(130, 52 + head.length * 16 + detail.length * 11.5 + 14);
  ensureSpace(ctx, heroH + 12);
  const top = ctx.y;
  ctx.page.drawRectangle({ x: MARGIN_X, y: top - heroH, width: CONTENT_W, height: heroH, color: WHITE, borderColor: BORDER, borderWidth: 0.5 });

  // Score dial, with the three bands under it.
  const cx = MARGIN_X + 74;
  const cy = top - 46;
  ctx.page.drawCircle({ x: cx, y: cy, size: 32, color: WHITE, borderColor: vColor, borderWidth: 3 });
  putCenter(ctx.page, String(score), cx, cy - 5, 22, ctx.bold, NAVY);
  putCenter(ctx.page, '/ 100', cx, cy - 18, 7.5, ctx.helv, MUTED);
  putCenter(ctx.page, 'Haulock risk score. Lower is better.', cx, top - 90, 6.5, ctx.helv, MUTED);
  const bands: Array<{ id: string; label: string; range: string; color: Color }> = [
    { id: 'low', label: 'LOW', range: '0-30', color: GREEN },
    { id: 'medium', label: 'CAUTION', range: '31-60', color: AMBER },
    { id: 'high', label: 'HIGH', range: '61-100', color: RED },
  ];
  const bw = 42, bgap = 3, bx0 = cx - (bw * 3 + bgap * 2) / 2;
  bands.forEach((b, i) => {
    const on = b.id === v;
    const x = bx0 + i * (bw + bgap);
    ctx.page.drawRectangle({ x, y: top - 118, width: bw, height: 20, color: on ? b.color : GREY_BG });
    putCenter(ctx.page, b.label, x + bw / 2, top - 106, 6, ctx.bold, on ? WHITE : MUTED);
    putCenter(ctx.page, b.range, x + bw / 2, top - 114.5, 6, ctx.helv, on ? WHITE : MUTED);
  });

  put(ctx.page, 'RISK LEVEL', rx, top - 20, 7.5, ctx.bold, MUTED);
  put(ctx.page, verdictText, rx, top - 37, 16, ctx.bold, vColor);
  let y = top - 58;
  for (const ln of head) { put(ctx.page, ln, rx, y, 13, ctx.bold, NAVY); y -= 16; }
  y -= 2;
  for (const ln of detail) { put(ctx.page, ln, rx, y, 9, ctx.helv, MUTED); y -= 11.5; }
  ctx.y -= heroH + 10;
}

// An impersonator on a spoofed number usually can't name the officer.
function drawConfirmWho(ctx: DrawCtx, r: Carrier) {
  const officers: string[] = (r.officers || []).filter(Boolean).slice(0, 2);
  if (!officers.length || !r.phone) return;
  drawNote(ctx, 'Confirm who you are dealing with',
    `Call ${fmtPhone(r.phone)} (the number on FMCSA's record) and ask for ${officers.join(' or ')}, ${officers.length > 1 ? 'the officers' : 'the officer'} on the company's FMCSA filing${r.censusAsOf ? ` (updated ${fmtDay(r.censusAsOf)})` : ''}.`);
}

// The "what checked out" list from the report page, with the same rule:
// a chip is left out when a scored flag on the same topic contradicts it.
function checkedOut(r: Carrier): string[] {
  const scored = (r.flags || []).filter((f: any) => (Number(f?.pts) || 0) > 0);
  const flagged = (re: RegExp) => scored.some((f: any) => re.test(String(f.title || '')));
  const carrierActive = r.commonAuthority === 'Active' || r.contractAuthority === 'Active';
  const brokerActive = r.brokerAuthority === 'Active';
  const ok: string[] = [];
  if (carrierActive || brokerActive) ok.push(`${carrierActive && brokerActive ? 'Carrier & broker' : carrierActive ? 'Carrier' : 'Broker'} authority active`);
  if (r.authorityAge && !/reactivated/i.test(r.authorityAge) && !flagged(/^Authority (age under|recently reactivated)/)) ok.push(`${r.authorityAge} of authority`);
  if (carrierActive && r.bipdOnFile != null && r.bipdOnFile > 0 && !(r.bipdRequired != null && r.bipdOnFile < r.bipdRequired)) ok.push(`${money(r.bipdOnFile)} liability on file`);
  if (brokerActive && r.bondOnFile != null && r.bondOnFile >= 75) ok.push('Broker bond on file');
  if (r.outOfService === false) ok.push('Not out of service');
  if (r.addressCheck?.found && !r.addressCheck.isMailbox && !flagged(/^(Address |Business at this address)/)) ok.push('Address checks out');
  if (r.webPresence?.verified) ok.push('Website confirmed');
  if (r.webReputation?.ok && (r.webReputation.hits || []).length === 0) ok.push('No fraud reports online');
  return ok;
}

// How the score was built: every finding that added points, heaviest
// first, then what came back fine.
function drawScoreBreakdown(ctx: DrawCtx, r: Carrier) {
  const flags: any[] = Array.isArray(r.flags) ? r.flags : [];
  const scored = flags.filter((f) => (Number(f?.pts) || 0) > 0).sort((a, b) => (Number(b.pts) || 0) - (Number(a.pts) || 0));
  const rawTotal = scored.reduce((s, f) => s + (Number(f.pts) || 0), 0);
  const infoCount = flags.length - scored.length;
  const score = typeof r.score === 'number' ? r.score : 0;
  section(ctx, `How we got ${score}/100`, { keep: 40 });
  if (!scored.length) {
    para(ctx, 'Nothing added points. Every check below came back fine.', { color: NAVY });
  } else {
    const tx = MARGIN_X + 40;
    const row = (pts: string, ptsColor: Color, text: string, textColor: Color, font: PDFFont) => {
      const lines = wrap(text, font, 9, PAGE_W - MARGIN_X - tx);
      ensureSpace(ctx, lines.length * 12 + 2);
      putRight(ctx.page, pts, MARGIN_X + 30, ctx.y - 8.5, 9, ctx.bold, ptsColor);
      for (const ln of lines) { put(ctx.page, ln, tx, ctx.y - 8.5, 9, font, textColor); ctx.y -= 12; }
      ctx.y -= 2;
    };
    for (const f of scored) {
      row(`+${f.pts}`, f.sev === 'critical' ? RED : f.sev === 'warning' ? AMBER_DARK : MUTED, String(f.title || 'Risk signal'), NAVY, ctx.helv);
    }
    ctx.page.drawLine({ start: { x: MARGIN_X, y: ctx.y }, end: { x: PAGE_W - MARGIN_X, y: ctx.y }, thickness: 0.4, color: BORDER });
    ctx.y -= 3;
    row(String(score), NAVY, `Total${rawTotal > 100 ? ` (capped at 100 - findings add up to ${rawTotal})` : ''}. Details for each are under Red flags at the end of this report.`, MUTED, ctx.helv);
  }
  if (infoCount > 0) para(ctx, `${plural(infoCount, 'other note')} under Red flags for context, not scored.`, { size: 8 });
  const ok = checkedOut(r);
  if (ok.length) {
    subheading(ctx, 'What checked out');
    chips(ctx, ok.map((text) => ({ text, tone: 'good' as Tone })));
  }
}

function drawSources(ctx: DrawCtx, r: Carrier) {
  const sources: any[] = Array.isArray(r.sources) ? r.sources : [];
  if (!sources.length) return;
  section(ctx, 'Sources scanned', { keep: 40 });
  grid(ctx, sources.map((s) => ({
    label: String(s.name || 'Source'),
    // Older saved reports carry the raw fetch error.
    value: /aborted|timed? ?out/i.test(String(s.note || '')) ? "Didn't respond in time - try Scan again" : String(s.note || (s.ok ? 'Checked' : 'Not checked')),
    bar: s.ok ? GREEN : FAINT,
    tone: s.ok ? undefined : ('muted' as Tone),
  })), 3, { valueSize: 8.5 });
}

// ----- identity, authority and insurance -------------------------------------

function drawIdentity(ctx: DrawCtx, r: Carrier) {
  const officers: string[] = (r.officers || []).filter(Boolean);
  const backfilledEmail = (r.backfilled || []).some((b: any) => b?.field === 'emailDomain');
  section(ctx, 'Identity');
  grid(ctx, [
    { label: 'Legal name', value: r.name || '—' },
    { label: 'DBA', value: r.dba || '—' },
    { label: 'Physical address', value: r.address || '—' },
    // Only when FMCSA (Motus) has a mailing address that is a different place.
    r.motus?.mailingAddress && { label: 'Mailing address', value: r.motus.mailingAddress, sub: 'From FMCSA Motus' },
    r.motus?.country && { label: 'Country', value: countryName(r.motus.country), sub: 'Business address is outside the US' },
    r.motus?.rfc && { label: 'RFC (Mexican tax ID)', value: r.motus.rfc },
    { label: 'Phone', value: r.phone ? fmtPhone(r.phone) : '— (not in FMCSA)' },
    { label: officers.length > 1 ? 'Company officers' : 'Company officer', value: officers.length ? officers.join(' · ') : 'Not on FMCSA record' },
    r.fmcsaEmail
      ? { label: 'Email on FMCSA filing', value: r.fmcsaEmail }
      : { label: 'Email domain', value: r.emailDomain ? `${r.emailDomain}${backfilledEmail ? ' (from an earlier FMCSA record)' : ''}` : 'Not on FMCSA record' },
    // QCMobile has no grant date; age comes from FMCSA's authority history
    // when it could be fetched. Say so instead of a bare dash.
    { label: 'Authority age', value: r.authorityAge || (r.authorityHistory?.checked ? 'No grant on record' : 'Unavailable'), tone: r.authorityAge && /reactivated/i.test(r.authorityAge) ? 'warn' : undefined },
  ]);
}

// "2026-03-15" style dates, or "Overdue" / "Not overdue" from FMCSA's Y/N
// flag. Never "Current" without a date.
function mcs150Label(r: Carrier): string {
  const date = r.mcs150Date || r.sms?.carrier?.mcs150Date;
  if (date) return r.mcs150Outdated === true ? `Overdue (${date})` : String(date);
  if (r.mcs150Outdated === true) return 'Overdue';
  if (r.mcs150Outdated === false) return 'Not overdue';
  return '—';
}

function drawFmcsa(ctx: DrawCtx, r: Carrier) {
  // Carrier authority (common or contract) and broker authority are
  // separate roles; red only when NEITHER is active.
  const carrierActive = r.commonAuthority === 'Active' || r.contractAuthority === 'Active';
  const brokerActive = r.brokerAuthority === 'Active';
  const known = Boolean(r.commonAuthority || r.contractAuthority || r.brokerAuthority || r.authorityStatus);
  const noneActive = known && !carrierActive && !brokerActive && !(r.authorityStatus === 'Active' && !r.commonAuthority && !r.contractAuthority && !r.brokerAuthority);
  const carrierVal = carrierAuthorityLabel(r);
  const applied: string[] = r.motusApplied || [];
  const filings: any[] = r.insuranceFilings?.filings || [];
  const primary = filings.find((f) => /^BIPD\/Primary/i.test(f.coverage) && f.effectiveDate)
    || filings.find((f) => /^BIPD/i.test(f.coverage) && f.effectiveDate)
    || filings.find((f) => /SURETY|TRUST/i.test(f.coverage) && f.effectiveDate);
  const insuranceSub = primary ? `${/SURETY|TRUST/i.test(primary.coverage) ? 'Bond' : 'Liability'} since ${fmtDay(primary.effectiveDate)}${primary.insurer ? ` · ${primary.insurer}` : ''}` : undefined;
  // A broker that runs no trucks is judged on its $75,000 bond or trust
  // fund; FMCSA doesn't require liability insurance from it.
  const brokerOnly = brokerActive && r.commonAuthority !== 'Active' && r.contractAuthority !== 'Active' && r.bondOnFile != null;
  const reviewAgeDays = r.lastReview?.date ? -daysFromToday(r.lastReview.date) : 0;

  section(ctx, 'FMCSA authority & insurance');
  grid(ctx, [
    {
      label: 'Carrier authority',
      value: carrierVal === 'Pending' ? 'Applied for, not granted' : carrierVal,
      tone: carrierActive ? 'good' : noneActive ? 'warn' : undefined,
      sub: applied.includes('carrier authority') ? "From FMCSA Motus: not in FMCSA's older record yet"
        : !carrierActive && r.motus?.carrierStatus === 'Pending' ? "Application pending with FMCSA (Motus). Until it's granted, this company can't legally haul for-hire loads across state lines." : undefined,
    },
    {
      label: 'Broker authority',
      value: r.brokerAuthority === 'Pending' ? 'Applied for, not granted' : r.brokerAuthority || '—',
      tone: brokerActive ? 'good' : noneActive ? 'warn' : undefined,
      sub: applied.includes('broker authority') ? "From FMCSA Motus: not in FMCSA's older record yet"
        : !brokerActive && r.motus?.brokerStatus === 'Pending' ? "Application pending with FMCSA (Motus). Until it's granted, this company can't legally arrange loads for other carriers." : undefined,
    },
    {
      label: 'Safety rating',
      value: r.safetyRating || 'Not rated',
      tone: /unsatisfactory|conditional/i.test(r.safetyRating || '') ? 'warn' : undefined,
      sub: r.safetyRatingDate ? `Rated ${fmtDay(r.safetyRatingDate)}` : 'Most companies are never reviewed, so "Not rated" is normal.',
    },
    // FMCSA's latest audit of the company (MCS-150 census). Only on new reports.
    (r.insuranceFilings || r.lastReview) && {
      label: 'Last FMCSA audit',
      value: r.lastReview ? r.lastReview.label : 'None on record',
      sub: r.lastReview ? `${fmtDay(r.lastReview.date)}${reviewAgeDays > 3 * 365 ? ` · ${Math.floor(reviewAgeDays / 365)} years ago` : ''}` : undefined,
    },
    { label: 'Out-of-service', value: r.outOfService === true ? 'Yes' : r.outOfService === false ? 'No' : '—', tone: r.outOfService === true ? 'warn' : r.outOfService === false ? 'good' : undefined },
    brokerOnly
      ? { label: 'Insurance on file', value: r.bondOnFile > 0 ? `${money(r.bondOnFile)} broker bond or trust fund` : 'No broker bond or trust fund', tone: r.bondOnFile < 75 ? 'warn' : 'good', sub: insuranceSub }
      : {
          label: 'Insurance on file',
          value: r.insuranceSummary || '—',
          tone: r.bipdOnFile === 0 || (r.cargoRequired && r.cargoOnFile === 0) ? 'warn'
            : r.bipdOnFile != null && r.bipdOnFile > 0 ? 'good' : undefined,
          sub: insuranceSub,
        },
    r.motus?.boc3?.agent && {
      label: 'Process agent (BOC-3)',
      value: r.motus.boc3.agent,
      sub: [r.motus.boc3.city, r.motus.boc3.state].filter(Boolean).join(', ') || undefined,
    },
    { label: 'MCS-150', value: mcs150Label(r), tone: r.mcs150Outdated === true ? 'warn' : undefined },
  ]);
}

function coverageLabel(coverage: string): string {
  if (/^BIPD\/Primary/i.test(coverage)) return 'Liability · primary';
  if (/^BIPD\/Excess/i.test(coverage)) return 'Liability · excess';
  if (/^BIPD/i.test(coverage)) return 'Liability';
  if (/CARGO/i.test(coverage)) return 'Cargo';
  if (/SURETY/i.test(coverage)) return 'Broker bond';
  if (/TRUST/i.test(coverage)) return 'Broker trust fund';
  return coverage || 'Coverage';
}

// Every insurance filing FMCSA has for the company, and how past ones ended.
function drawInsuranceFilings(ctx: DrawCtx, r: Carrier) {
  const ins = r.insuranceFilings;
  if (!ins) return; // reports saved before filings were added
  section(ctx, 'Insurance filings', {
    right: ins.asOf ? `FMCSA data as of ${fmtDay(ins.asOf)}` : undefined,
    sub: "What insurers have filed with FMCSA. FMCSA has no expiration date: a filing stays in force until the insurer cancels it, with at least 30 days' notice, and that notice shows up here.",
  });
  if (!ins.checked) {
    para(ctx, "FMCSA's insurance filings couldn't be loaded when this scan ran. Run Scan again for the latest.", { color: NAVY });
    return;
  }
  const today = new Date().toISOString().slice(0, 10);
  const order = (f: any) => (/^BIPD\/Primary/i.test(f.coverage) ? 0 : /^BIPD/i.test(f.coverage) ? 1 : /SURETY|TRUST/i.test(f.coverage) ? 2 : 3);
  const filings: any[] = [...(ins.filings || [])].sort((a, b) => order(a) - order(b) || String(b.effectiveDate || '').localeCompare(String(a.effectiveDate || '')));
  if (!filings.length) {
    para(ctx, 'No active insurance filings on record with FMCSA.', { color: NAVY });
  } else {
    entries(ctx, filings.map((f) => {
      const pending = f.cancelEffectiveDate && f.cancelEffectiveDate >= today && f.cancelEffectiveDate !== f.effectiveDate;
      const days = pending ? daysFromToday(f.cancelEffectiveDate) : 0;
      return {
        title: `${coverageLabel(f.coverage)}${f.maxCoverageK > 0 ? ` · ${money(f.maxCoverageK)}` : ''}`,
        sub: [
          `${f.insurer || 'Insurer not listed'}${f.policyNumber ? ` · ${f.policyNumber}` : ''}`,
          `${f.effectiveDate ? `In force since ${fmtDay(f.effectiveDate)}` : 'Start date not listed'}${f.postedDate ? ` · filed with FMCSA ${fmtDay(f.postedDate)}` : ''}`,
        ],
        right: pending ? `CANCELS ${fmtDay(f.cancelEffectiveDate).toUpperCase()} · ${plural(days, 'DAY', 'DAYS')}` : 'IN FORCE',
        rightTone: pending ? (days <= 30 ? 'warn' : 'caution') : 'good',
      } as Entry;
    }));
  }
  // Policies that ended, and how. Absent on reports saved before it was added.
  const past: any[] | null = Array.isArray(ins.history) ? ins.history : null;
  if (!past) return;
  const cancelled24m = Number(ins.cancelled24m) || 0;
  subheading(ctx, 'Past policies',
    past.length ? (cancelled24m === 0 ? 'None cancelled by an insurer in the last 24 months' : `${cancelled24m} cancelled by the insurer in the last 24 months`) : undefined,
    cancelled24m >= 2 ? 'caution' : undefined);
  if (!past.length) {
    para(ctx, 'No ended policies on record with FMCSA.');
    return;
  }
  para(ctx, 'How each earlier policy ended. "Cancelled by insurer" can be non-payment or simply a move to another insurer; "Replaced" means a new filing took over the same day.', { size: 8 });
  const ENDED: Record<string, { text: string; tone: Tone }> = {
    cancelled: { text: 'CANCELLED BY INSURER', tone: 'caution' },
    replaced: { text: 'REPLACED, NO GAP', tone: 'muted' },
    'name-change': { text: 'RE-FILED: NAME CHANGE', tone: 'muted' },
    transferred: { text: 'TRANSFERRED', tone: 'muted' },
    ended: { text: 'ENDED', tone: 'muted' },
  };
  entries(ctx, past.map((f) => {
    const how = ENDED[f.ended] || ENDED.ended;
    return {
      title: [coverageLabel(f.coverage), f.maxCoverageK > 0 ? money(f.maxCoverageK) : null, f.insurer || 'Insurer not listed', f.policyNumber || null].filter(Boolean).join(' · '),
      regular: true,
      sub: [f.effectiveDate ? `${fmtDay(f.effectiveDate)} to ${fmtDay(f.endedDate)}` : `Ended ${fmtDay(f.endedDate)}`],
      right: how.text,
      rightTone: how.tone,
    } as Entry;
  }));
}

// Every action FMCSA has on record for the company's operating authority.
function drawAuthorityHistory(ctx: DrawCtx, r: Carrier) {
  const h = r.authorityHistory;
  const events: any[] = Array.isArray(h?.events) ? h.events : [];
  if (!h?.checked || !events.length) return;
  const lapses = Number(h.lapses24m) || 0;
  const notices = Number(h.notices24m) || 0;
  section(ctx, 'Authority history', { sub: "Every action FMCSA has on record for this company's operating authority, newest first." });
  chips(ctx, [
    h.firstGrantDate && { text: `First granted ${fmtDay(h.firstGrantDate)}` },
    // FMCSA's Motus history didn't answer: no claim about suspensions.
    h.incomplete
      ? { text: "Changes since May 2026 couldn't be loaded. Run Scan again.", tone: 'caution' as Tone }
      : { text: lapses === 0 ? 'No suspensions in the last 24 months' : `Suspended ${lapses === 1 ? 'once' : `${lapses} times`} in the last 24 months`, tone: (lapses === 0 ? 'good' : lapses === 1 ? 'caution' : 'warn') as Tone },
    !h.incomplete && notices > 0 && { text: `${plural(notices, 'revocation notice')} in 24 months, dropped in time`, tone: 'caution' as Tone },
  ]);
  entries(ctx, events.map((e) => ({
    dot: e.corrected ? FAINT
      : e.kind === 'suspended' || e.kind === 'revoked' ? RED
        : e.kind === 'notice' ? AMBER
          : e.kind === 'granted' || e.kind === 'reinstated' ? GREEN : FAINT,
    date: fmtDay(e.date),
    title: `${e.text || 'Authority action'}${e.authority ? ` · ${e.authority}` : ''}`,
    strike: Boolean(e.corrected),
    sub: [e.detail, e.corrected && "FMCSA later reversed this as its own error. It isn't counted against the company."],
  })));
  para(ctx, "A revocation notice is FMCSA's warning when an insurer files a cancellation. It is dropped if new coverage is filed in time; if not, FMCSA suspends the authority.", { size: 8 });
}

// What FMCSA's Motus system (its licensing system since May 2026) has on
// file, where it differs from FMCSA's older record, and suspension notices.
function drawMotus(ctx: DrawCtx, r: Carrier) {
  const m = r.motus;
  if (!m?.found) return;
  const diffs: any[] = r.registryDiffs || [];
  const notices: any[] = (m.suspensions || []).slice(0, 3);
  const phone = m.phone && String(m.phone).length === 10 ? fmtPhone(String(m.phone)) : m.phone;
  const yesNo = (v: any) => (v === true ? 'Yes' : v === false ? 'No' : 'Not stated');
  const STATUS: Record<string, { text: string; tone: Tone }> = {
    active: { text: 'ACTIVE', tone: 'good' },
    inactive: { text: 'NOT ACTIVE', tone: 'warn' },
    pending: { text: 'APPLIED FOR, NOT GRANTED', tone: 'caution' },
    withdrawn: { text: 'APPLICATION WITHDRAWN', tone: 'muted' },
  };
  section(ctx, 'FMCSA Motus record', {
    right: m.asOf ? `Motus data as of ${fmtDay(m.asOf)}` : undefined,
    sub: "What FMCSA's licensing system has on file. Since May 2026 changes are recorded in Motus first and FMCSA's other records catch up later, so when they disagree, go by Motus.",
  });
  if ((m.authorities || []).length) {
    subheading(ctx, 'Authorities and applications');
    entries(ctx, m.authorities.map((a: any) => {
      const st = STATUS[String(a.status || '').toLowerCase()] || { text: String(a.status || 'Not stated').toUpperCase(), tone: 'muted' as Tone };
      return { title: a.type || 'Authority', regular: true, right: st.text, rightTone: st.tone };
    }));
  }
  const fk = (k: any) => (typeof k === 'number' ? money(k) : null);
  grid(ctx, [
    m.legalName && { label: 'Registered name', value: m.legalName },
    m.dbaName && { label: 'DBA', value: m.dbaName },
    m.mc && { label: 'MC number', value: String(m.mc) },
    phone && { label: 'Phone', value: String(phone) },
    m.address && { label: 'Business address', value: m.address },
    { label: 'Mailing address', value: m.mailingAddress || 'Same as the business address' },
    m.country && { label: 'Country', value: countryName(m.country) },
    m.rfc && { label: 'RFC (Mexican tax ID)', value: m.rfc },
    (fk(m.bipdOnFile) || fk(m.bipdRequired)) && { label: 'Liability insurance', value: `${fk(m.bipdOnFile) || 'None'} on file${fk(m.bipdRequired) ? ` · ${fk(m.bipdRequired)} required` : ''}` },
    (m.cargoRequired != null || m.cargoOnFile != null) && { label: 'Cargo insurance', value: `Required: ${yesNo(m.cargoRequired)} · On file: ${yesNo(m.cargoOnFile)}` },
    (m.bondRequired != null || m.bondOnFile != null) && { label: 'Bond or trust fund', value: `Required: ${yesNo(m.bondRequired)} · On file: ${yesNo(m.bondOnFile)}` },
    m.boc3?.agent && { label: 'Process agent (BOC-3)', value: `${m.boc3.agent}${m.boc3.city ? `, ${[m.boc3.city, m.boc3.state].filter(Boolean).join(', ')}` : ''}` },
  ]);
  subheading(ctx, "Motus compared with FMCSA's older record");
  if (!diffs.length) {
    para(ctx, 'No differences in name, phone, address, authority or liability insurance.', { color: GREEN });
  } else {
    table(ctx,
      ['Field', 'Motus (newer)', `FMCSA older record${r.mcs150Date ? ` · MCS-150 ${fmtDay(r.mcs150Date)}` : ''}`],
      diffs.map((d) => [
        String(d.label || d.field || ''),
        { text: String(d.motus ?? '—'), tone: d.concern && /Authority|bipd/i.test(String(d.field || '')) ? ('warn' as Tone) : undefined },
        String(d.fmcsa ?? '—'),
      ]),
      [0.22, 0.4, 0.38]);
  }
  if (notices.length) {
    subheading(ctx, 'Suspension notices FMCSA served');
    entries(ctx, notices.map((n) => ({
      dot: /involuntary/i.test(String(n.type || '')) ? RED : AMBER,
      title: String(n.type || 'Suspension notice'),
      regular: true,
      sub: [[n.servedDate ? `Served ${fmtDay(n.servedDate)}` : null, n.authority || null].filter(Boolean).join(' · ')],
    })));
  }
}

function drawOperations(ctx: DrawCtx, r: Carrier) {
  const fleet = r.powerUnits != null ? `${r.powerUnits} power units${r.drivers != null ? ` · ${r.drivers} drivers` : ''}` : '—';
  const rate = (v: any, nat: any) => (v != null && Number.isFinite(Number(v))
    ? `${Number(v).toFixed(2)}%${nat != null && Number.isFinite(Number(nat)) ? ` (nat. avg ${Number(nat).toFixed(2)}%)` : ''}`
    : '—');
  const rateTone = (v: any, nat: any): Tone => {
    if (v == null || nat == null) return undefined;
    const a = Number(v), b = Number(nat);
    return a > b * 1.5 ? 'warn' : a < b ? 'good' : undefined;
  };
  section(ctx, 'Operations & safety record');
  grid(ctx, [
    { label: 'Fleet size', value: fleet },
    { label: 'Classification', value: r.operation || '—' },
    {
      label: 'Total crashes',
      value: r.crashTotal != null ? String(r.crashTotal) : '—',
      tone: (r.crashTotal ?? 0) >= 10 ? 'warn' : undefined,
      sub: r.crashTotal != null ? (r.powerUnits ? `Last 24 months · ${r.powerUnits} trucks in the fleet` : 'Last 24 months') : undefined,
    },
    { label: 'Fatal crashes', value: r.fatalCrash != null ? String(r.fatalCrash) : '—', tone: (r.fatalCrash ?? 0) > 0 ? 'warn' : undefined },
    {
      label: 'Driver OOS rate',
      value: rate(r.driverOosRate, r.driverOosRateNat),
      tone: rateTone(r.driverOosRate, r.driverOosRateNat),
      sub: r.driverInspections ? `${r.driverOosInspections ?? 0} of ${r.driverInspections} driver inspections` : undefined,
    },
    {
      label: 'Vehicle OOS rate',
      value: rate(r.vehicleOosRate, r.vehicleOosRateNat),
      tone: rateTone(r.vehicleOosRate, r.vehicleOosRateNat),
      sub: r.vehicleInspections ? `${r.vehicleOosInspections ?? 0} of ${r.vehicleInspections} vehicle inspections` : undefined,
    },
  ]);
  para(ctx, 'OOS means out of service: the share of roadside inspections in the last 24 months where the inspector took the driver or truck off the road on the spot. Lower is better. Green when below the national average, red when more than 1.5x it. Crash counts don\'t say who was at fault.', { size: 7.5 });
}

// ----- web, address and reputation ------------------------------------------

function drawWebPresence(ctx: DrawCtx, r: Carrier) {
  const w = r.webPresence;
  if (!w?.configured) return;
  const found = !!w.found;
  // Same rule as the report page: a site is only "theirs" when its name
  // matches AND its listing has the FMCSA address or phone. Age and email
  // setup describe the site's owner, so they're shown only for a confirmed site.
  const confirmed = found && w.verified === true;
  section(ctx, 'Web presence', {
    right: !found ? 'No website found' : confirmed ? `Website confirmed · matches FMCSA ${w.verifiedBy === 'phone' ? 'phone' : 'address'}` : 'Possible website - not confirmed as theirs',
    rightTone: !found ? 'muted' : confirmed ? 'good' : 'caution',
    sub: 'We only treat a website as theirs when its name matches and its Google listing has their FMCSA address or phone.',
  });
  if (!found) {
    para(ctx, 'No public website found via Google search. Many small carriers operate without one - not conclusive on its own, but worth noting.', { color: NAVY });
    if (w.error) para(ctx, w.error, { size: 8, color: AMBER_DARK });
    return;
  }
  grid(ctx, [
    { label: confirmed ? 'Website' : 'Possible website', value: w.domain || w.url || '—', sub: [w.title, w.url && w.url !== w.domain ? w.url : null] },
    confirmed
      ? { label: 'Domain age', value: ageText(w.domainAgeDays), tone: w.domainAgeDays != null && w.domainAgeDays < 90 ? 'warn' : undefined }
      : { label: 'Domain age', value: 'Not checked - site not confirmed as theirs', tone: 'muted' },
  ]);
  if (!confirmed) {
    drawNote(ctx, null,
      `${w.nameMatch
        ? "The name matches, but this site's Google listing doesn't have their FMCSA address or phone (or it has no listing), so it could be another company's - or an impersonator's."
        : "This site came up in a search for the company, but neither its name nor its Google listing ties it to their FMCSA record."} Don't use phone numbers or emails from it to verify this company, and don't treat an email from this domain as proof of who sent it.`,
      AMBER_BG);
  }
  chips(ctx, [
    confirmed && w.hasMx != null && { text: w.hasMx ? 'MX configured' : 'No MX', tone: (w.hasMx ? 'good' : 'caution') as Tone },
    confirmed && w.hasSpf != null && { text: w.hasSpf ? 'SPF set' : 'No SPF', tone: (w.hasSpf ? 'good' : undefined) as Tone },
    confirmed && w.addressMatch && { text: 'Google listing at FMCSA address', tone: 'good' as Tone },
    confirmed && w.phoneMatch && { text: 'Google listing has FMCSA phone', tone: 'good' as Tone },
    w.nameMatch && { text: 'Name matches' },
  ]);
  if (confirmed && Array.isArray(w.socials) && w.socials.length) {
    subheading(ctx, 'Social media found on website');
    entries(ctx, w.socials.map((s: any) => ({ title: String(s.platform || 'Profile'), sub: [s.url] })));
  }
  if (w.snippet) para(ctx, `"${cleanSnippet(w.snippet)}"`, { size: 8.5, font: ctx.obl });
}

function drawAddressCheck(ctx: DrawCtx, r: Carrier) {
  const a = r.addressCheck;
  if (!a?.configured) return;
  // Same status as the report page's badge.
  const status: { text: string; tone: Tone } = a.error ? { text: "Couldn't check", tone: 'muted' }
    : !a.found ? { text: 'No listing at this address', tone: 'muted' }
      : a.isMailbox ? { text: `Mail-forwarding service${a.mailboxProvider ? ` (${a.mailboxProvider})` : ''}`, tone: 'caution' }
        : a.isResidence ? { text: 'Likely residential address (common for owner-operators)', tone: 'muted' }
          : a.businessStatus === 'CLOSED_PERMANENTLY' ? { text: 'Permanently closed', tone: 'warn' }
            // Saved before exact-address matching existed: the listing may be
            // at a nearby address. Make no claim either way.
            : a.addressMatched !== true ? { text: 'Nearby listing - address not confirmed', tone: 'muted' }
              : a.nameMatches ? { text: 'Listed at this address under their name', tone: 'good' }
                : { text: 'A different business is listed here', tone: 'caution' };
  section(ctx, 'Address verification', {
    right: status.text,
    rightTone: status.tone,
    sub: 'Cross-checked the FMCSA address against Google Places. Only a listing at the exact same address (street, number, ZIP and suite) counts.',
  });
  const places: Cell = a.error
    ? { label: 'Google Places match', value: "Google Places didn't respond, so the address wasn't checked. This is not a finding.", tone: 'muted' }
    : a.found && a.isResidence
      ? { label: 'Google Places match', value: 'No business listed at this address', sub: `${a.matchedAddress ? `${a.matchedAddress} · ` : ''}usually a home. Normal for owner-operators.` }
      : a.found
        ? { label: 'Google Places match', value: a.matchedName || '—', sub: a.matchedAddress || undefined }
        : { label: 'Google Places match', value: 'No Google listing at exactly this address', tone: 'muted' };
  grid(ctx, [{ label: 'FMCSA address', value: r.address || '—' }, places]);
  if (a.found && !a.isResidence) {
    chips(ctx, [
      a.businessStatus && { text: String(a.businessStatus), tone: (a.businessStatus === 'OPERATIONAL' ? 'good' : 'caution') as Tone },
      ...((a.types || []) as string[]).slice(0, 6).map((t) => ({ text: t })),
    ]);
  }
}

function drawReputation(ctx: DrawCtx, r: Carrier) {
  const w = r.webReputation;
  if (!w?.configured) return;
  section(ctx, 'Online reputation', { sub: 'Haulock searched the web for this company\'s name together with words like fraud, scam and lawsuit, and kept results from trusted sites.' });
  if (!w.ok) {
    para(ctx, "The web search didn't respond when this scan ran. Run Scan again for the latest.", { color: NAVY });
    return;
  }
  const hits: any[] = Array.isArray(w.hits) ? w.hits : [];
  const review: any[] = Array.isArray(w.reviewHits) ? w.reviewHits : [];
  grid(ctx, [
    { label: 'Fraud reports found', value: hits.length ? plural(hits.length, 'page') : 'None on trusted sites', tone: hits.length ? 'warn' : 'good' },
    { label: 'Other pages to review', value: review.length ? `${review.length} (court cases or mentions, not scored)` : 'None' },
  ]);
  // Pages a red flag already lists are shown there, with the flag.
  const underFlags = new Set<string>();
  for (const f of Array.isArray(r.flags) ? r.flags : []) for (const h of flagHits(f, r)) underFlags.add(String(h.url));
  const rest = [...hits.slice(0, 8), ...review.slice(0, 5)].filter((h) => !(h?.url && underFlags.has(String(h.url))));
  if (rest.length) {
    para(ctx, 'A result means the name appears on that page, not that the page accuses the company. Open each one to see what it actually says.', { size: 8 });
    entries(ctx, rest.map(webHitEntry));
  }
  if (underFlags.size) para(ctx, `${plural(underFlags.size, 'page')} found by this search ${underFlags.size === 1 ? 'is' : 'are'} listed under Red flags.`, { size: 8 });
}

// The web pages a red flag carries: its own links, or for the web
// reputation flag, the search hits (same rule as the report page).
function flagHits(f: any, r: Carrier): any[] {
  const src = Array.isArray(f?.links) ? f.links : /^Web reputation/i.test(String(f?.title || '')) ? r.webReputation?.hits : null;
  return (Array.isArray(src) ? src : []).filter((h: any) => h?.url);
}

function webHitEntry(h: any): Entry {
  const tag = h.category === 'fraud' ? 'Mentions fraud' : h.category ? 'Not scored' : '';
  return {
    title: String(h.title || h.url || 'Web page'),
    sub: [
      [h.domain, tag].filter(Boolean).join(' · '),
      h.snippet ? cleanSnippet(h.snippet) : null,
      h.url ? { text: String(h.url), tone: 'muted' as Tone } : null,
    ],
  };
}

// ----- rate con, PDF forensics, email domain, cross-references --------------

function drawRateCon(ctx: DrawCtx, r: Carrier) {
  const rc = r.rateCon;
  if (!rc) return;
  const score = Number(rc.fraud_score);
  section(ctx, 'Rate con extraction', {
    right: Number.isFinite(score) ? `AI fraud score · ${score}/100` : undefined,
    rightTone: score >= 61 ? 'warn' : score >= 31 ? 'caution' : 'good',
    sub: 'What Claude pulled from the PDF - we verify the broker above.',
  });
  const cells = (rows: Array<[string, any]>): Cell[] => rows.filter(([, v]) => v != null && v !== '').map(([label, v]) => ({ label, value: String(v) }));
  subheading(ctx, 'Broker (sender) · verified above');
  const broker = cells([
    ['Name', rc.broker_name],
    ['MC', rc.broker_mc ? `MC-${rc.broker_mc}` : null],
    ['DOT', rc.broker_dot ? `DOT-${rc.broker_dot}` : null],
    ['Email', rc.broker_email],
    ['Phone', rc.broker_phone],
    ['Address', rc.broker_address],
  ]);
  // Two columns: emails and addresses need the width.
  if (broker.length) grid(ctx, broker, 2); else para(ctx, 'No broker details visible on this rate con.');
  subheading(ctx, 'Carrier (you) · rate con addressed to');
  const carrier = cells([
    ['Name', rc.carrier_name],
    ['MC', rc.carrier_mc ? `MC-${String(rc.carrier_mc).replace(/[^0-9]/g, '')}` : null],
    ['DOT', rc.carrier_dot ? `DOT-${String(rc.carrier_dot).replace(/[^0-9]/g, '')}` : null],
  ]);
  if (carrier.length) grid(ctx, carrier, 2); else para(ctx, 'No carrier details visible on this rate con.');
  const load = cells([
    ['Load ID', rc.load_id],
    ['Rate', rc.rate_amount != null ? `$${Number(rc.rate_amount).toLocaleString('en-US')}` : null],
    ['Origin', rc.origin],
    ['Destination', rc.destination],
    ['Pickup', rc.pickup_date],
    ['Delivery', rc.delivery_date],
    ['Equipment', rc.equipment],
    ['Commodity', rc.commodity],
    ['Weight', rc.weight],
  ]);
  if (load.length) {
    subheading(ctx, 'Load details');
    grid(ctx, load, 3);
  }
  if (rc.notes) {
    subheading(ctx, 'AI notes');
    para(ctx, rc.notes, { color: NAVY });
  }
  if (Array.isArray(rc.fraud_reasons) && rc.fraud_reasons.length) {
    subheading(ctx, 'Fraud signals in the rate con');
    chips(ctx, rc.fraud_reasons.map((t: string) => ({ text: String(t), tone: 'warn' as Tone })));
  }
}

function drawPdfCheck(ctx: DrawCtx, r: Carrier, evidenceImgs: any[] = []) {
  const p = r.pdfCheck;
  if (!p) return;
  const v = p.verdict;
  section(ctx, 'Was this rate con edited?', {
    right: v === 'likely_tampered' ? 'Likely edited' : v === 'suspicious' ? 'Worth a look' : 'No signs of editing',
    rightTone: v === 'likely_tampered' ? 'warn' : v === 'suspicious' ? 'caution' : 'good',
    sub: 'We also checked the PDF itself: every saved version, white-out boxes and what is under them (scans too), text typed on top, edits after signing and AI labels.',
  });
  if (p.summary) para(ctx, p.summary, { color: NAVY });
  // What the check can't see, so "nothing found" isn't read as "proven genuine".
  const limits: string[] = (Array.isArray(p.limits) ? p.limits : []).filter((t: any) => typeof t === 'string' && t);
  if (limits.length) drawNote(ctx, "What this check can't see", limits.join(' '));
  const evidence: any[] = (Array.isArray(p.evidence) ? p.evidence : []).slice(0, 4);
  if (evidence.length) {
    subheading(ctx, "What's under the cover-up");
    evidence.forEach((e, i) => drawEvidence(ctx, e, evidenceImgs[i] || null));
  }
  const flags: any[] = (Array.isArray(p.flags) ? p.flags : []).filter((f: any) => f?.sev !== 'info');
  if (evidence.length && flags.length) subheading(ctx, 'Findings');
  entries(ctx, flags.map((f) => ({ dot: f.sev === 'critical' ? RED : AMBER, title: String(f.title || 'Finding'), sub: [f.desc] })));
  para(ctx, 'The full PDF forensics report is on the online report.', { size: 8 });
}

// One cover-up, side by side: what is underneath (the scan's own pixels or
// text still in the file) and what the page shows on top.
function drawEvidence(ctx: DrawCtx, e: any, img: any) {
  const gap = 6, pad = 7, headH = 15;
  const colW = (CONTENT_W - gap) / 2;
  const inner = colW - pad * 2;
  const head = fit(ctx.bold, `PAGE ${e?.page ?? '?'} · ${String(e?.label || 'Cover-up').toUpperCase()}`, 6.5, CONTENT_W - pad * 2);
  const leftLabel = e?.kind === 'text' ? 'HIDDEN UNDERNEATH (STILL IN THE FILE)' : 'UNDERNEATH, IN THE ORIGINAL SCAN';
  const rightLabel = e?.kind === 'typed' ? 'TYPED ON TOP' : 'WHAT THE PAGE SHOWS';
  const hidden = e?.hiddenText ? String(e.hiddenText) : '';
  const shown = e?.shownText ? String(e.shownText) : '';

  let imgW = 0, imgH = 0;
  if (img) {
    const s = Math.min(inner / img.width, 110 / img.height, 2);
    imgW = img.width * s;
    imgH = img.height * s;
  }
  type Ln = { text: string; size: number; font: PDFFont; color: Color };
  const lines = (text: string, size: number, font: PDFFont, color: Color): Ln[] =>
    wrap(text, font, size, inner).map((t) => ({ text: t, size, font, color }));
  const left: Ln[] = hidden
    ? (img ? lines(`The scan's text layer reads "${hidden}"`, 7.5, ctx.helv, MUTED) : lines(hidden, 11, ctx.bold, NAVY))
    : img ? [] : lines("A picture of this spot isn't saved with the report. Run the PDF check on the same file to see it.", 7.5, ctx.helv, MUTED);
  const right: Ln[] = shown ? lines(shown, 11, ctx.bold, NAVY) : lines('A blank white box', 9, ctx.helv, MUTED);
  const textH = (ls: Ln[]) => ls.reduce((h, l) => h + l.size * 1.3, 0);
  const leftH = pad + 10 + (img ? imgH + (left.length ? 4 : 0) : 0) + textH(left) + pad;
  const rightH = pad + 10 + textH(right) + pad;
  const rowH = Math.max(leftH, rightH);

  ensureSpace(ctx, headH + rowH + 8);
  const top = ctx.y;
  ctx.page.drawRectangle({ x: MARGIN_X, y: top - headH, width: CONTENT_W, height: headH, color: GREY_BG });
  put(ctx.page, head, MARGIN_X + pad, top - 9.8, 6.5, ctx.bold, MUTED);
  const rowTop = top - headH;
  const cols: Array<{ x: number; bg: Color; label: string; labelColor: Color; ls: Ln[]; pic: boolean }> = [
    { x: MARGIN_X, bg: RED_BG, label: leftLabel, labelColor: RED, ls: left, pic: !!img },
    { x: MARGIN_X + colW + gap, bg: GREEN_BG, label: rightLabel, labelColor: GREEN, ls: right, pic: false },
  ];
  for (const c of cols) {
    ctx.page.drawRectangle({ x: c.x, y: rowTop - rowH, width: colW, height: rowH, color: c.bg });
    let cy = rowTop - pad;
    put(ctx.page, fit(ctx.bold, c.label, 6.5, inner), c.x + pad, cy - 5.6, 6.5, ctx.bold, c.labelColor);
    cy -= 10;
    if (c.pic) {
      ctx.page.drawRectangle({ x: c.x + pad, y: cy - imgH, width: imgW, height: imgH, color: WHITE, borderColor: BORDER, borderWidth: 0.5 });
      ctx.page.drawImage(img, { x: c.x + pad, y: cy - imgH, width: imgW, height: imgH });
      cy -= imgH + (c.ls.length ? 4 : 0);
    }
    for (const l of c.ls) {
      put(ctx.page, l.text, c.x + pad, cy - l.size * 0.88, l.size, l.font, l.color);
      cy -= l.size * 1.3;
    }
  }
  ctx.y -= headH + rowH + 8;
}

function drawEmailDomain(ctx: DrawCtx, r: Carrier) {
  const d = r.domain;
  if (!d) return;
  const verdict = d.verdict === 'high' ? 'HIGH RISK' : d.verdict === 'medium' ? 'CAUTION' : d.verdict === 'low' ? 'LOW RISK' : 'UNKNOWN';
  section(ctx, 'Email domain check', {
    right: `${verdict}${d.score != null ? ` · ${d.score}/100` : ''}`,
    rightTone: d.verdict === 'high' ? 'warn' : d.verdict === 'medium' ? 'caution' : d.verdict === 'low' ? 'good' : 'muted',
    sub: [r.queriedEmail ? `You searched with ${r.queriedEmail}.` : null, `${d.domain || ''}${d.whois?.registrar ? ` · ${d.whois.registrar}` : ''}`].filter(Boolean).join(' '),
  });
  // A match with the company's website only means something when the site
  // is confirmed as theirs; against an unconfirmed one it proves nothing.
  const queried = (r.queriedEmail || '').toLowerCase().split('@').pop()?.replace(/^www\./, '') || '';
  const site = (r.webPresence?.domain || '').toLowerCase().replace(/^www\./, '');
  const exact = queried && site && queried === site;
  if (exact && r.webPresence?.verified === true) {
    drawNote(ctx, 'Email matches the website we confirmed for this company',
      `${r.queriedEmail} uses ${queried}, the same domain as the website whose Google listing has their FMCSA ${r.webPresence?.verifiedBy === 'phone' ? 'phone number' : 'address'}. A good sign - spoofed rate cons usually use a near-but-different domain. Email can still be forged, so confirm big changes (like payment details) by phone.`,
      GREEN_BG);
  } else if (exact) {
    drawNote(ctx, 'Same domain as a possible website - not confirmed as theirs',
      `${queried} is the domain of a site we found by searching the company name, but we couldn't tie that site to their FMCSA address or phone. This match doesn't show the email is from them. Call the company on a number you look up yourself.`);
  }
  const mx = d.mx || {};
  const dm = d.dmarc || {};
  grid(ctx, [
    { label: 'Domain age', value: ageText(d.whois?.ageDays), sub: d.whois?.creationDate ? `Registered ${fmtDay(d.whois.creationDate)}` : undefined },
    { label: 'Registrar', value: d.whois?.registrar || '—', sub: 'Where the domain is registered' },
    {
      label: 'Email provider',
      value: mx.hasMx ? (mx.provider || 'Custom / unknown') : mx.error ? "Couldn't check" : 'No email server',
      tone: mx.hasMx || mx.error ? undefined : 'warn',
      sub: mx.hasMx ? `${plural(mx.records?.length || 0, 'MX record')}${mx.provider ? '' : ' (no known provider match)'}`
        : mx.error ? 'The DNS lookup failed - not a finding' : "Can't receive email, so replies to this sender bounce.",
    },
    { label: 'SPF record', value: d.spf?.hasSpf ? 'Configured' : 'Not set', tone: d.spf?.hasSpf ? 'good' : 'muted', sub: d.spf?.hasSpf ? 'Anti-spoofing policy in place' : 'No sender policy' },
    dm.hasDmarc
      ? {
          label: 'DMARC policy',
          value: `p=${dm.policy || 'unknown'}`,
          tone: dm.policy === 'reject' || dm.policy === 'quarantine' ? 'good' : 'caution',
          sub: dm.policy === 'reject' ? 'Strong - receivers reject spoofed mail'
            : dm.policy === 'quarantine' ? 'Medium - receivers spam-bin spoofed mail'
              : dm.policy === 'none' ? "Weak - monitor-only, doesn't block spoofs" : 'Published, policy unknown',
        }
      : { label: 'DMARC policy', value: 'Not published', tone: 'muted', sub: "Receivers can't verify spoofed mail from this domain" },
    { label: 'Disposable provider', value: d.disposable ? 'Yes' : 'No', tone: d.disposable ? 'warn' : 'good', sub: d.disposable ? 'Throwaway email - major fraud signal' : 'Not on the public throwaway list' },
  ], 3);
  if (d.disposable) {
    drawNote(ctx, 'Disposable email service', 'This domain is on the public throwaway-email blocklist. No legitimate broker uses one.', RED_BG);
  }
  const flags: any[] = Array.isArray(d.flags) ? d.flags : [];
  if (flags.length) {
    subheading(ctx, 'Domain findings');
    entries(ctx, flags.map((f) => ({
      dot: f.sev === 'critical' ? RED : f.sev === 'warning' ? AMBER : FAINT,
      title: String(f.title || 'Finding'),
      sub: [f.desc],
      right: typeof f.pts === 'number' ? `+${f.pts}` : undefined,
      rightTone: f.sev === 'critical' ? 'warn' : f.sev === 'warning' ? 'caution' : 'muted',
    })));
  }
}

function drawCrossRefs(ctx: DrawCtx, r: Carrier) {
  // Only FMCSA-sourced links. Older saved reports may hold 'our-lookup'
  // links built from Haulock's own past verdicts; those aren't evidence.
  const links: any[] = (r.chameleonLinks || []).filter((l: any) => l?.source !== 'our-lookup');
  const ents: any[] = r.linkedEntities || [];
  if (!links.length && !ents.length) return;
  section(ctx, 'Cross-references & shared identifiers', {
    right: plural(links.length + ents.length, 'link'),
    rightTone: 'caution',
    sub: 'FMCSA records sharing this phone or address, and other companies named in news and industry coverage. A shared mention is not proof of a relationship.',
  });
  if (links.length) {
    subheading(ctx, 'Other FMCSA records sharing this phone or address');
    entries(ctx, links.map((l) => ({
      dot: l.badStatus ? RED : FAINT,
      title: String(l.name || 'Unknown company'),
      sub: [[l.mc && `MC-${l.mc}`, l.dot && `DOT-${l.dot}`].filter(Boolean).join(' · ') || 'No ID', l.reason],
      right: `${String(l.matchedOn || 'shared').toUpperCase()} MATCH${l.badStatus ? '' : ' · NOT SCORED'}`,
      rightTone: l.badStatus ? 'warn' : 'muted',
    })));
  }
  if (ents.length) {
    subheading(ctx, 'Other companies named in the same coverage');
    entries(ctx, ents.map((e) => {
      const sources: string[] = Array.isArray(e.sources) ? e.sources : [];
      return {
        title: e.kind === 'mc' ? `MC-${e.value}` : e.kind === 'dot' ? `DOT-${e.value}` : String(e.value || ''),
        sub: [`${String(e.kind || '').toUpperCase()} · cited ${e.citations ?? 0}x · ${plural(sources.length, 'source')}`, sources.slice(0, 3).join(' · ')],
      };
    }));
    para(ctx, "These companies were named in the same coverage as this one. That alone doesn't mean they're related. Run a separate Haulock scan on any of them.", { size: 8 });
  }
}

// ----- FMCSA SMS and roadside activity --------------------------------------

const BASIC_ORDER = ['unsafeDriving', 'hoursOfService', 'driverFitness', 'controlledSubstances', 'vehicleMaintenance', 'hazmat', 'crashIndicator'] as const;
const BASIC_LABELS: Record<string, string> = {
  unsafeDriving: 'Unsafe Driving',
  hoursOfService: 'Hours-of-Service Compliance',
  driverFitness: 'Driver Fitness',
  controlledSubstances: 'Controlled Substances / Alcohol',
  vehicleMaintenance: 'Vehicle Maintenance',
  hazmat: 'Hazardous Materials Compliance',
  crashIndicator: 'Crash Indicator',
};
const BASIC_DESC: Record<string, string> = {
  unsafeDriving: 'Speeding, reckless driving, lane changes - driver behavior on the road.',
  hoursOfService: 'Logbook violations · driving past allowed hours · falsifying logs.',
  driverFitness: 'Medical certification · CDL validity · driver-qualification files.',
  controlledSubstances: 'Drug & alcohol testing program compliance.',
  vehicleMaintenance: 'Brake, tire, lighting, and roadside-repair violations.',
  hazmat: 'Hazardous-materials handling, paperwork, and equipment.',
  crashIndicator: "Crash history pattern relative to the carrier's exposure (miles + fleet).",
};

function basicCell(k: string, b: any): Cell {
  const hasContent = b && ((b.measure != null && b.measure > 0) || b.percentile != null || b.acuteCriticalViolations != null || (b.inspections != null && b.inspections > 0));
  if (!hasContent) return { label: BASIC_LABELS[k], value: 'No data', tone: 'muted', sub: BASIC_DESC[k] };
  // FMCSA's intervention threshold differs by BASIC.
  const threshold = k === 'hazmat' || k === 'driverFitness' || k === 'controlledSubstances' || k === 'vehicleMaintenance' ? 80 : 65;
  const federalAlert = b.alert === true;
  const overThreshold = !federalAlert && b.percentile != null && b.percentile >= threshold;
  const showPct = b.percentile != null;
  const value = showPct ? `${b.percentile}% percentile` : b.measure != null && b.measure > 0 ? `${Number(b.measure).toFixed(2)} measure` : '—';
  // FMCSA alerts on the percentile OR on acute/critical violations found in
  // an investigation, so a percentile under the line can still carry one.
  const reason = federalAlert && b.percentile != null
    ? (b.percentile >= threshold
      ? `FMCSA alert: ${b.percentile}% is ${b.percentile === threshold ? 'at' : 'above'} the ${threshold}% threshold. Adds +30 to the Haulock risk score.`
      : `FMCSA alert: the ${b.percentile}% percentile is under the ${threshold}% threshold, so the alert likely comes from acute or critical violations found in an investigation. Adds +30 to the Haulock risk score.`)
    : federalAlert ? 'FMCSA marked this BASIC for federal intervention. Adds +30 to the Haulock risk score.'
      : overThreshold ? `Above threshold: ${b.percentile}% is ${b.percentile === threshold ? 'at' : 'above'} the ${threshold}% FMCSA monitoring line, but FMCSA hasn't escalated it to an alert. Informational only.`
        : null;
  return {
    label: BASIC_LABELS[k],
    value,
    tone: federalAlert ? 'warn' : overThreshold ? 'caution' : undefined,
    bg: federalAlert ? RED_BG : overThreshold ? AMBER_BG : undefined,
    sub: [
      reason,
      showPct && b.measure != null && b.measure > 0 ? `Measure ${Number(b.measure).toFixed(2)}` : b.inspections > 0 ? `${plural(b.inspections, 'inspection')} fed this score` : null,
      b.acuteCriticalViolations != null
        ? (b.acuteCriticalViolations === 0 ? 'Clean investigation record · 0 acute/critical findings' : `${plural(b.acuteCriticalViolations, 'acute/critical investigation finding')}`)
        : null,
      BASIC_DESC[k],
    ],
  };
}

function drawSms(ctx: DrawCtx, r: Carrier) {
  const s = r.sms;
  if (!s?.fetched) return;
  // Reports saved before a parser fix carry FMCSA's threshold as a
  // "percentile" on BASICs with no measure; FMCSA only ranks carriers that
  // have a measure, so drop those (same guard as the report page).
  const basics: Record<string, any> = Object.fromEntries(Object.entries(s.basics || {}).map(([k, b]: [string, any]) => [
    k, b && b.percentile != null && !(b.measure > 0) ? { ...b, percentile: undefined } : b,
  ]));
  const alerted = BASIC_ORDER.filter((k) => basics[k]?.alert).length;
  const withData = BASIC_ORDER.filter((k) => {
    const b = basics[k];
    return b && ((b.measure != null && b.measure > 0) || b.percentile != null || b.acuteCriticalViolations != null || (b.inspections != null && b.inspections > 0));
  }).length;
  section(ctx, 'FMCSA Safety Measurement System (SMS)', {
    right: alerted ? `${plural(alerted, 'BASIC alert')} active` : 'No active alerts',
    rightTone: alerted ? 'warn' : 'good',
    sub: `BASIC scores, inspections & crashes over the last 24 months, direct from FMCSA SMS, the federal safety scoring system.${r.dot ? ` Canonical page: ai.fmcsa.dot.gov/SMS/Carrier/${r.dot}/Overview.aspx` : ''}`,
  });

  // Carrier overview. SMS updates monthly and FMCSA's registry daily, so
  // where they differ the live value is shown under the SMS one.
  const o = s.carrier || {};
  if (o.totalTrucks != null || o.totalDrivers != null || o.cargoHauled || o.carrierOperation || o.mcs150Mileage != null) {
    const trucksDiffer = o.totalTrucks != null && r.powerUnits != null && o.totalTrucks !== r.powerUnits;
    const driversDiffer = o.totalDrivers != null && r.drivers != null && o.totalDrivers !== r.drivers;
    const opDiffer = o.carrierOperation && r.operation && String(o.carrierOperation).toLowerCase() !== String(r.operation).toLowerCase();
    const anyDiffer = trucksDiffer || driversDiffer || opDiffer;
    subheading(ctx, 'Carrier overview (FMCSA SMS)', anyDiffer ? 'SMS lags primary' : undefined, 'caution');
    grid(ctx, [
      o.totalTrucks != null && { label: 'Total trucks', value: String(o.totalTrucks), tone: trucksDiffer ? 'caution' : undefined, sub: trucksDiffer ? `live: ${r.powerUnits}` : undefined },
      o.totalDrivers != null && { label: 'Total drivers', value: String(o.totalDrivers), tone: driversDiffer ? 'caution' : undefined, sub: driversDiffer ? `live: ${r.drivers}` : undefined },
      o.carrierOperation && { label: 'Operation', value: String(o.carrierOperation), sub: opDiffer ? `live: ${r.operation}` : undefined },
      o.cargoHauled && { label: 'Cargo hauled', value: String(o.cargoHauled) },
      o.mcs150Mileage != null && { label: 'MCS-150 mileage', value: Number(o.mcs150Mileage).toLocaleString('en-US'), sub: o.mcs150MileageYear ? `${o.mcs150MileageYear} reporting year` : undefined },
      o.hazmatCarrier != null && { label: 'Hazmat carrier', value: o.hazmatCarrier ? 'Yes' : 'No', tone: o.hazmatCarrier ? 'warn' : undefined },
    ], 3);
    if (anyDiffer) {
      drawNote(ctx, 'Why these numbers differ from Operations & safety record',
        "FMCSA SMS recomputes its dataset monthly, so it lags real changes by a few weeks. Operations & safety record shows the carrier's current FMCSA registry values; this section shows what SMS captured during its last monthly refresh. A growing carrier will show a higher live number than SMS does.",
        AMBER_BG);
    }
  }

  subheading(ctx, 'BASIC measures', withData === 0 ? "Below FMCSA's data-sufficiency threshold for public display" : undefined);
  para(ctx, 'FMCSA scores carriers in 7 safety categories. Lower is better. The percentile ranks the carrier against peers in their cargo group (0 = best, 100 = worst); the measure is the raw violation rate from inspections. A red FMCSA Alert is a federal intervention flag and adds +30 to the risk score. Amber "above threshold" means the percentile crossed FMCSA\'s monitoring line and is informational only. FMCSA hides some scores and alert symbols from public view, so a missing score is not a clean bill of health.', { size: 8 });
  grid(ctx, BASIC_ORDER.map((k) => basicCell(k, basics[k])), 2);

  const ins = s.inspections;
  if (ins) {
    const pctOf = (pct: any, n: number, of: number) => (pct != null ? Number(pct) : of > 0 ? Math.round((n / of) * 1000) / 10 : null);
    const vehPct = pctOf(ins.vehicleOosPct, ins.vehicleOosCount, ins.vehicleInspections);
    const drvPct = pctOf(ins.driverOosPct, ins.driverOosCount, ins.driverInspections);
    const vehNat = ins.vehicleNationalAvgPct != null ? Number(ins.vehicleNationalAvgPct) : null;
    const drvNat = ins.driverNationalAvgPct != null ? Number(ins.driverNationalAvgPct) : null;
    subheading(ctx, 'Inspections (last 24 months)');
    grid(ctx, [
      { label: 'Vehicle inspections', value: String(ins.vehicleInspections ?? 0) },
      { label: 'Vehicle OOS', value: `${ins.vehicleOosCount ?? 0}${vehPct != null ? ` · ${vehPct.toFixed(1)}%` : ''}`, tone: vehPct != null && vehNat != null && vehPct > vehNat ? 'warn' : undefined, sub: vehNat != null ? `nat avg ${vehNat.toFixed(1)}%` : undefined },
      { label: 'Driver inspections', value: String(ins.driverInspections ?? 0) },
      { label: 'Driver OOS', value: `${ins.driverOosCount ?? 0}${drvPct != null ? ` · ${drvPct.toFixed(1)}%` : ''}`, tone: drvPct != null && drvNat != null && drvPct > drvNat ? 'warn' : undefined, sub: drvNat != null ? `nat avg ${drvNat.toFixed(1)}%` : undefined },
    ], 4);
    const total = (ins.vehicleInspections || 0) + (ins.driverInspections || 0);
    const part = (label: string, pct: number | null, nat: number | null) =>
      pct == null || nat == null ? null : `${label} OOS is ${pct > nat ? 'above' : 'at or below'} the national average (${pct.toFixed(1)}% vs ${nat.toFixed(1)}%)`;
    const parts = [part('Vehicle', vehPct, vehNat), part('driver', drvPct, drvNat)].filter(Boolean);
    para(ctx, total === 0 ? 'No roadside inspections on file in the last 24 months.'
      : vehPct === 0 && drvPct === 0 ? `${total} total inspections, zero out-of-service findings - strong safety performance.`
        : `${total} total inspections in 24 months.${parts.length ? ` ${parts.join('; ')}.` : ''}`, { size: 8 });
  }

  const cr = s.crashes;
  if (cr) {
    // Plain-English readout relative to fleet size: the usual benchmark is
    // ~0.2-0.4 reportable crashes per truck per year, over SMS's 24 months.
    const fleet = o.totalTrucks ?? r.powerUnits ?? null;
    const perTruckYear = fleet ? cr.total / 2 / fleet : null;
    const high = perTruckYear != null ? perTruckYear > 0.4 && cr.total >= 3 : cr.total >= 10;
    const fatalAlarm = cr.fatal > 0 && (fleet == null || fleet < 50);
    subheading(ctx, 'Crashes (last 24 months)');
    grid(ctx, [
      { label: 'Total', value: String(cr.total ?? 0), tone: high ? 'warn' : undefined },
      { label: 'Fatal', value: String(cr.fatal ?? 0), tone: fatalAlarm ? 'warn' : undefined },
      { label: 'Injury', value: String(cr.injury ?? 0) },
      { label: 'Tow-away', value: String(cr.towaway ?? 0) },
    ], 4);
    const line = cr.total === 0 ? 'Zero reported crashes in the last 24 months.'
      : fatalAlarm ? `${plural(cr.fatal, 'fatal crash', 'fatal crashes')} on file. Read the full SMS Crashes report before you tender.`
        : perTruckYear != null
          ? `${plural(cr.total, 'crash', 'crashes')} in 24 months across ${plural(fleet, 'truck')}: about ${perTruckYear.toFixed(2)} per truck per year, ${high ? 'above' : perTruckYear < 0.2 ? 'below' : 'within'} the usual 0.2-0.4.${cr.fatal > 0 ? ` Includes ${plural(cr.fatal, 'fatal crash', 'fatal crashes')} - FMCSA counts crashes regardless of fault.` : ''}`
          : `${plural(cr.total, 'crash', 'crashes')} in 24 months. Fleet size unknown, so we can't compare this to similar carriers.`;
    para(ctx, line, { size: 8, color: high || fatalAlarm ? RED : MUTED });
    // FMCSA's carrier record and SMS update on different schedules.
    if (r.crashTotal != null && r.crashTotal !== cr.total) {
      para(ctx, `FMCSA's carrier record shows ${r.crashTotal}; SMS (updated monthly) shows ${cr.total}. The two sources update on different schedules.`, { size: 8 });
    }
  }
  para(ctx, [
    'Provenance: pulled directly from FMCSA SMS · cached 7 days · refreshed weekly to match SMS update cadence.',
    s.lastUpdate ? `FMCSA last updated this carrier's SMS record: ${s.lastUpdate}.` : null,
    s.lastSafetyMeasurementDate ? `Last safety measurement period: ${s.lastSafetyMeasurementDate}.` : null,
  ].filter(Boolean).join(' '), { size: 7.5 });
}

const eventPlace = (loc: string, state: string) => [loc && String(loc).toUpperCase() !== state ? loc : '', state].filter(Boolean).join(', ') || 'Location not reported';

function inspectionResult(e: InspectionEvent): { label: string; tone: Tone } {
  if (e.oos > 0) {
    const who = e.driverOos && !e.vehicleOos ? ' · driver' : e.vehicleOos && !e.driverOos ? ' · vehicle' : '';
    return { label: `Out of service${who}`, tone: 'warn' };
  }
  if (e.violations > 0) return { label: plural(e.violations, 'violation'), tone: 'caution' };
  return { label: 'Clean', tone: 'good' };
}

const monthLabel = (m: string) => {
  const t = Date.parse(`${m}-15T12:00:00Z`);
  return Number.isFinite(t) ? new Date(t).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }) : m;
};

// Inspections per month split by result, with crash counts under the bars.
function monthChart(ctx: DrawCtx, months: SafetyActivity['byMonth']) {
  if (!months?.length) return;
  const chartH = 60;
  ensureSpace(ctx, chartH + 50);
  put(ctx.page, 'Inspections per month', MARGIN_X, ctx.y - 8, 8, ctx.helv, MUTED);
  let lx = PAGE_W - MARGIN_X;
  const legend: Array<[string, Color, boolean]> = [['Crash', NAVY, true], ['Out of service', RED, false], ['Violations', AMBER, false], ['Clean', GREEN, false]];
  for (const [label, color, round] of legend) {
    const tw = widthOf(ctx.helv, label, 7);
    put(ctx.page, label, lx - tw, ctx.y - 8, 7, ctx.helv, MUTED);
    if (round) ctx.page.drawCircle({ x: lx - tw - 6, y: ctx.y - 5.5, size: 3, color });
    else ctx.page.drawRectangle({ x: lx - tw - 9, y: ctx.y - 8.5, width: 6, height: 6, color });
    lx -= tw + 22;
  }
  ctx.y -= 18;
  const gap = 2;
  const bw = (CONTENT_W - gap * (months.length - 1)) / months.length;
  const max = Math.max(1, ...months.map((m) => m.clean + m.violations + m.oos));
  const base = ctx.y - chartH;
  months.forEach((m, i) => {
    const x = MARGIN_X + i * (bw + gap);
    const total = m.clean + m.violations + m.oos;
    if (!total) {
      ctx.page.drawRectangle({ x, y: base, width: bw, height: 2, color: GREY_BG });
    } else {
      let y = base;
      for (const [n, color] of [[m.clean, GREEN], [m.violations, AMBER], [m.oos, RED]] as Array<[number, Color]>) {
        if (!n) continue;
        const h = Math.max(1.5, (n / max) * chartH);
        ctx.page.drawRectangle({ x, y, width: bw, height: h, color });
        y += h;
      }
    }
    if (m.crashes) {
      ctx.page.drawCircle({ x: x + bw / 2, y: base - 8, size: 5, color: NAVY });
      putCenter(ctx.page, String(m.crashes), x + bw / 2, base - 10.3, 6, ctx.bold, WHITE);
    }
  });
  ctx.y = base - 16;
  put(ctx.page, monthLabel(months[0].month), MARGIN_X, ctx.y - 7, 7, ctx.helv, MUTED);
  putRight(ctx.page, 'This month', PAGE_W - MARGIN_X, ctx.y - 7, 7, ctx.helv, MUTED);
  ctx.y -= 16;
}

// Every roadside inspection and crash in the last 24 months, from FMCSA's
// inspection and crash files (refreshed daily).
function drawSafetyActivity(ctx: DrawCtx, r: Carrier, a: SafetyActivity | null) {
  if (!r.dot) return;
  section(ctx, 'FMCSA roadside inspections & crashes', { right: 'Last 24 months · updated daily' });
  if (!a) {
    para(ctx, "FMCSA's inspection records didn't respond when this PDF was made. See the online report for every inspection and crash.", { color: NAVY });
    return;
  }
  const i = a.inspections;
  const c = a.crashes;
  if (i.total === 0 && c.total === 0) {
    para(ctx, `No inspections or crashes on file. FMCSA has no roadside inspections or reportable crashes for DOT-${r.dot} in the last 24 months. Common for new or small fleets. It also means there's no safety history to judge by.`, { color: NAVY });
    return;
  }
  const pct = (n: number) => (i.total ? Math.round((n / i.total) * 100) : 0);
  grid(ctx, [
    { label: 'Inspections', value: `${i.total.toLocaleString('en-US')}${i.truncated ? '+' : ''}`, sub: `${a.last30?.inspections ?? 0} in the last 30 days` },
    { label: 'Clean', value: `${pct(i.clean)}%`, tone: 'good', sub: `${i.clean.toLocaleString('en-US')} with no violations` },
    { label: 'Out of service', value: i.oos.toLocaleString('en-US'), tone: i.oos ? 'warn' : undefined, bg: i.oos ? RED_BG : undefined, sub: `${i.vehicleOos} vehicle · ${i.driverOos} driver` },
    { label: 'Crashes', value: String(c.total), tone: c.fatal ? 'warn' : undefined, bg: c.fatal ? RED_BG : undefined, sub: `${c.fatal ? `${c.fatal} fatal · ` : ''}${c.injury} with injuries` },
  ], 4);
  if (i.last) {
    para(ctx, `Last inspected ${fmtDay(i.last.date)} · ${eventPlace(i.last.location, i.last.state)} · ${inspectionResult(i.last).label}`, { size: 8.5, color: NAVY });
  }
  monthChart(ctx, a.byMonth || []);

  const recent = i.recent || [];
  if (recent.length) {
    subheading(ctx, 'Latest inspections', recent.length > 1 ? `${recent.length} most recent` : undefined);
    entries(ctx, recent.map((e) => {
      const rs = inspectionResult(e);
      return {
        date: fmtDay(e.date),
        title: eventPlace(e.location, e.state),
        sub: [
          `${e.levelLabel || (e.level ? `Level ${e.level}` : 'Inspection')}${e.postCrash ? ' · after a crash' : ''}`,
          ...(e.details || []).map((v) => ({
            text: `\u2022 ${v.desc}${v.oos ? ' · out of service' : ''} · ${v.unit === 'driver' ? 'driver' : v.unit === 'vehicle' ? 'vehicle' : v.code}`,
            tone: (v.oos ? 'warn' : undefined) as Tone,
          })),
        ],
        right: rs.label.toUpperCase(),
        rightTone: rs.tone,
      } as Entry;
    }));
  }
  const crashes = c.recent || [];
  if (crashes.length) {
    subheading(ctx, 'Crashes', crashes.length > 10 ? '10 most recent' : undefined);
    entries(ctx, crashes.slice(0, 10).map((e) => ({
      date: fmtDay(e.date),
      title: `${eventPlace(e.city || e.location, e.state)}${e.city && e.location ? ` · ${e.location}` : ''}`,
      regular: true,
      right: [e.fatalities > 0 && `${e.fatalities} FATAL`, e.injuries > 0 && `${e.injuries} INJUR${e.injuries === 1 ? 'Y' : 'IES'}`, e.towAway && 'TOW-AWAY'].filter(Boolean).join(' · ') || 'REPORTED CRASH',
      rightTone: (e.fatalities > 0 ? 'warn' : e.injuries > 0 ? 'caution' : 'muted') as Tone,
    })));
    para(ctx, "FMCSA crash records don't say who was at fault.", { size: 8 });
  }
  para(ctx, "Source: FMCSA Vehicle Inspection File and Crash File on data.transportation.gov. Inspections show up a few days after they happen. Driver names aren't public.", { size: 7.5 });
}

// ----- archive, identity history, red flags ---------------------------------

// What FMCSA had on file about 5 years ago. Background only, not scored.
function drawArchive(ctx: DrawCtx, r: Carrier) {
  const d = r.legacyReference;
  const matches: any[] = d?.emailMatches || [];
  if (!d || !(d.rating || matches.length)) return;
  section(ctx, 'FMCSA archive · historical reference', {
    right: 'Snapshot · ~5 years ago',
    sub: "What FMCSA had on file for this company about 5 years ago. Useful for spotting big changes (new owner, new address, much bigger fleet). It isn't part of today's score, because a lot changes in 5 years.",
  });
  if (d.rating?.riskOverall) {
    grid(ctx, [{
      label: 'Archived risk rating',
      value: String(d.rating.riskOverall),
      sub: [
        typeof d.rating.trucksTotal === 'number' ? `Fleet size at the time: ${plural(d.rating.trucksTotal, 'truck')}` : null,
        'Pulled from our FMCSA archive snapshot. Operators and ownership change, so compare against the current FMCSA data above before drawing conclusions.',
      ],
    }], 1);
  }
  if (matches.length) {
    subheading(ctx, 'Other FMCSA records using the same email', plural(matches.length, 'match', 'matches'), 'caution');
    para(ctx, `In the FMCSA archive snapshot, this email address was also tied to ${plural(matches.length, 'other registered carrier')}. This can be legitimate (multi-MC operators, shared dispatch services, accountants registering for clients), but it's worth a closer look if you see other red flags.`, { size: 8 });
    entries(ctx, matches.slice(0, 8).map((m) => ({
      title: m.otherCarrier?.name || 'Unknown carrier',
      sub: [[m.otherCarrier?.mc && `MC-${m.otherCarrier.mc}`, m.otherCarrier?.dot && `DOT-${m.otherCarrier.dot}`].filter(Boolean).join(' · ') || 'No ID on record'],
    })));
    drawNote(ctx, 'How to use this', 'If any of these other carriers are inactive, out of service, or have FMCSA enforcement actions, treat the shared email as a yellow flag, not proof. If they all look clean, this is probably one operator running multiple legitimate MCs.');
  }
}

// Readable names for the snapshot fields — keep in sync with
// HISTORY_FIELD_LABELS in components/Haulock.tsx.
const HISTORY_FIELD_LABELS: Record<string, string> = {
  initial: 'First scan recorded',
  name: 'Legal name',
  dba: 'DBA',
  address: 'Physical address',
  phone: 'Phone',
  emailDomain: 'Email domain',
  authorityStatus: 'Operating authority',
  commonAuthority: 'Common authority',
  brokerAuthority: 'Broker authority',
  contractAuthority: 'Contract authority',
  authorityGrantDate: 'Authority granted',
  safetyRating: 'Safety rating',
  outOfService: 'Out-of-service',
  bipdOnFile: 'Liability insurance',
  bondOnFile: 'Surety bond',
  cargoOnFile: 'Cargo insurance',
  cargoRequired: 'Cargo required',
  mcs150Date: 'MCS-150 date',
  mcs150Outdated: 'MCS-150 outdated',
  powerUnits: 'Power units',
  drivers: 'Drivers',
  crashTotal: 'Total crashes',
  fatalCrash: 'Fatal crashes',
  fax: 'Fax',
  emailFull: 'Email',
};
const fieldLabel = (k: string) => HISTORY_FIELD_LABELS[k] || k;
// FMCSA crash counts cover a rolling 24 months, so a lower number usually
// means an old crash aged out, not that a record was erased.
const ROLLING_WINDOW_FIELDS = new Set(['crashTotal', 'fatalCrash']);

// FMCSA writes the same address many ways ("ROAD" vs "RD", ZIP vs ZIP+4).
// Normalize before comparing so a reformatted address isn't shown as a move.
function normalizeHistoryValue(v: string): string {
  return v
    .toUpperCase()
    .replace(/\b(\d{5})-\d{4}\b/g, '$1')
    .replace(/\bROAD\b/g, 'RD').replace(/\bSTREET\b/g, 'ST').replace(/\bAVENUE\b/g, 'AVE')
    .replace(/\bDRIVE\b/g, 'DR').replace(/\bBOULEVARD\b/g, 'BLVD').replace(/\bSUITE\b/g, 'STE')
    .replace(/\bHIGHWAY\b/g, 'HWY').replace(/\bLANE\b/g, 'LN').replace(/\bCOURT\b/g, 'CT')
    .replace(/[^A-Z0-9]/g, '');
}

const rawHistValue = (v: any): string => (v == null || v === '' ? '—' : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v));

// Coverage amounts are stored in thousands of dollars.
function histValue(k: string, v: any): string {
  if ((k === 'bipdOnFile' || k === 'bondOnFile' || k === 'cargoOnFile') && v != null && v !== '' && Number.isFinite(Number(v))) {
    return Number(v) > 0 ? money(Number(v)) : 'None';
  }
  return rawHistValue(v);
}

// The dated change timeline Haulock keeps for the company.
function drawIdentityHistory(ctx: DrawCtx, history: CarrierSnapshotRow[]) {
  if (!history?.length) return;
  section(ctx, 'Identity history', {
    right: plural(history.length, 'snapshot'),
    sub: 'Address, authority, insurance, and fleet-size changes Haulock has seen for this company over time.',
    keep: 150, // the explanation box below, plus the first entry's heading
  });
  drawNote(ctx, 'Where this comes from',
    "The oldest entry is from Haulock's FMCSA archive (about 5 years ago). After that, Haulock saves a copy of FMCSA's record each time anyone looks this company up, and each entry shows what differs from the copy before it. The date shown is when Haulock noticed the difference, not when FMCSA recorded it. Fields that simply weren't in an older copy are listed separately, because they aren't real changes.");
  history.forEach((row, i) => {
    const fields: string[] = Array.isArray(row.changed_fields) ? row.changed_fields : [];
    const isInitial = fields.includes('initial');
    const data: any = row.data || {};
    const prev: any = history[i + 1]?.data || {};
    const ageYears = (Date.now() - Date.parse(row.captured_at)) / (365 * 86_400_000);
    // Never an exact date for archive entries: it came from one imported snapshot.
    const when = row.source === 'partner-2021' || ageYears >= 4 ? 'FMCSA archive · ~5 years ago' : fmtDay(row.captured_at);
    // Sort this entry's fields into real changes and noise: missing from the
    // older copy, missing from this copy, or the same value reformatted.
    const real: string[] = [], formatting: string[] = [], added: string[] = [], missing: string[] = [];
    if (!isInitial) {
      for (const f of fields) {
        const before = rawHistValue(prev[f]), after = rawHistValue(data[f]);
        if (before === after) continue;
        if (before === '—') added.push(f);
        else if (after === '—') missing.push(f);
        else if (normalizeHistoryValue(before) === normalizeHistoryValue(after)) formatting.push(f);
        else real.push(f);
      }
    }
    const tags = [when, i === 0 ? 'Latest' : null, isInitial ? 'First record' : null].filter(Boolean).join(' · ');
    const summary = isInitial ? undefined : [
      real.length ? plural(real.length, 'real change') : added.length ? 'First full FMCSA record' : 'No real changes',
      added.length && real.length ? `${added.length} first recorded` : null,
      formatting.length ? `${formatting.length} formatting only` : null,
    ].filter(Boolean).join(' · ');
    subheading(ctx, tags, summary, real.length ? 'caution' : undefined);
    if (isInitial) {
      const baseline = Object.entries(data).filter(([k, v]) => v != null && v !== '' && k !== 'fingerprint');
      if (!baseline.length) {
        para(ctx, 'First snapshot recorded - Haulock will track changes from here forward.');
      } else {
        para(ctx, 'What FMCSA had on file at the time of this snapshot:', { size: 8, font: ctx.obl });
        grid(ctx, baseline.map(([k, v]) => ({ label: fieldLabel(k), value: histValue(k, v) })), 3, { valueSize: 8.5 });
      }
      return;
    }
    const changeCell = (f: string, muted: boolean): Cell => {
      const agedOut = ROLLING_WINDOW_FIELDS.has(f) && Number(data[f]) < Number(prev[f]);
      return {
        label: `${fieldLabel(f)}${muted ? ' · formatting only' : ''}`,
        value: histValue(f, data[f]),
        tone: muted ? 'muted' : undefined,
        sub: [`Was: ${histValue(f, prev[f])}`, agedOut ? 'FMCSA counts crashes over a rolling 24 months, so older ones drop off.' : null],
      };
    };
    grid(ctx, [...real.map((f) => changeCell(f, false)), ...formatting.map((f) => changeCell(f, true))], 2);
    if (added.length) {
      para(ctx, "First recorded here - not in the older copy, so this isn't a change:", { size: 8 });
      chips(ctx, added.map((f) => ({ text: `${fieldLabel(f)}: ${histValue(f, data[f])}` })));
    }
    if (missing.length) {
      para(ctx, `Not included in this copy: ${missing.map(fieldLabel).join(', ')}. That usually means the data source didn't return the field, not that the company removed it.`, { size: 8 });
    }
  });
  para(ctx, 'History compounds with every search. The longer Haulock runs, the deeper this timeline goes.', { size: 7.5, font: ctx.obl });
}

function drawRedFlags(ctx: DrawCtx, r: Carrier) {
  const flags: any[] = Array.isArray(r.flags) ? r.flags : [];
  section(ctx, 'Red flags detected', { right: plural(flags.length, 'flag'), keep: 70 });
  if (!flags.length) {
    para(ctx, 'No red flags detected for this company.', { color: GREEN });
    return;
  }
  for (const f of flags) {
    const sevColor = f.sev === 'critical' ? RED : f.sev === 'warning' ? AMBER : MUTED;
    const bg = f.sev === 'critical' ? RED_BG : f.sev === 'warning' ? AMBER_BG : CREAM;
    const pts = typeof f.pts === 'number' ? `+${f.pts}` : '';
    const ptsW = pts ? widthOf(ctx.bold, pts, 9) + 14 : 0;
    const title = wrap(f.title || 'Risk signal', ctx.bold, 10, CONTENT_W - 24 - ptsW);
    const desc = wrap(f.desc || '', ctx.helv, 9, CONTENT_W - 24);
    const cardH = 9 + title.length * 13 + (desc.length ? 3 + desc.length * 12 : 0) + 7;
    const metrics: any[] = Array.isArray(f.metrics) ? f.metrics : [];
    const hits = flagHits(f, r);
    // Keep the card with its details where they fit on one page.
    const textH = (t: any) => (t ? 22 + wrap(String(t), ctx.helv, 8.5, CONTENT_W).length * 11.2 : 0);
    const detailsH = Math.ceil(metrics.length / 3) * 36
      + (hits.length ? 56 + Math.min(hits.length, 8) * 44 : textH(f.details)) // 56: heading + the fixed explanation
      + textH(f.recommendation);
    ensureSpace(ctx, cardH + 8 + Math.min(detailsH, 300));
    const top = ctx.y;
    ctx.page.drawRectangle({ x: MARGIN_X, y: top - cardH, width: CONTENT_W, height: cardH, color: bg });
    ctx.page.drawRectangle({ x: MARGIN_X, y: top - cardH, width: 3, height: cardH, color: sevColor });
    let y = top - 9;
    for (const ln of title) { put(ctx.page, ln, MARGIN_X + 12, y - 8, 10, ctx.bold, NAVY); y -= 13; }
    if (pts) putRight(ctx.page, pts, PAGE_W - MARGIN_X - 12, top - 17, 9, ctx.bold, sevColor === MUTED ? MUTED : sevColor === AMBER ? AMBER_DARK : RED);
    if (desc.length) y -= 3;
    for (const ln of desc) { put(ctx.page, ln, MARGIN_X + 12, y - 7.5, 9, ctx.helv, MUTED); y -= 12; }
    ctx.y -= cardH + 6;

    // What the page shows when the flag is opened.
    if (metrics.length) grid(ctx, metrics.map((m) => ({ label: String(m.label || ''), value: String(m.value ?? '—'), bg: WHITE })), 3);
    if (hits.length) {
      subheading(ctx, 'What this means');
      para(ctx, "Haulock searched the web for this company's name together with words like fraud, scam and lawsuit, and kept results from trusted sites. A result means the name appears on that page, not that the page accuses the company. Open each one to see what it actually says.", { color: NAVY, size: 8.5 });
      entries(ctx, hits.slice(0, 8).map(webHitEntry));
    } else if (f.details) {
      subheading(ctx, 'What this means');
      para(ctx, String(f.details), { color: NAVY, size: 8.5 });
    }
    if (f.recommendation) {
      subheading(ctx, 'Recommended action');
      para(ctx, String(f.recommendation), { color: NAVY, size: 8.5 });
    }
    ctx.y -= 6;
  }
}

// ----- small helpers ---------------------------------------------------------

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function fmtPhone(p: string): string {
  return String(p).replace(/^(\d{3})(\d{3})(\d{4})$/, '($1) $2-$3');
}

// "2026-09-01" or an ISO time -> "Sep 1, 2026", read as a calendar day (no
// timezone shift). Anything else is shown as given.
function fmtDay(iso: string | null | undefined): string {
  if (!iso) return '—';
  const t = Date.parse(`${String(iso).slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(t) ? new Date(t).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }) : String(iso);
}

function daysFromToday(iso: string): number {
  const today = new Date().toISOString().slice(0, 10);
  return Math.round((Date.parse(`${String(iso).slice(0, 10)}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
}

// FMCSA coverage amounts are in thousands of dollars.
function money(k: number): string {
  return `$${(Number(k) * 1000).toLocaleString('en-US')}`;
}

function ageText(days: number | null | undefined): string {
  if (days == null || !Number.isFinite(Number(days))) return '—';
  return days < 365 ? `${days} days` : `${(days / 365).toFixed(1)} years`;
}

function countryName(c: string): string {
  return c === 'MX' ? 'Mexico' : c === 'CA' ? 'Canada' : String(c);
}

function cleanSnippet(s: string): string {
  return String(s || '')
    .replace(/<\/?[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&#x27;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

function slug(s: string): string {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 40);
}
