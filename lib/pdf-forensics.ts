import { createHash } from 'crypto';
import {
  PDFArray, PDFBool, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString, decodePDFRawStream,
} from 'pdf-lib';
import { jpegC2pa, readC2pa, sourceTypeLabel, type C2paInfo } from './c2pa';
import { grayCropPng, imageGray, inkIn, type Gray, type GrayResult, type Ink } from './pdf-pixels';

// PDF tamper analysis. Two layers:
//   1. Metadata: dates, producer/creator, XMP vs Info, editing tools.
//   2. Structure: every saved version inside the file (incremental updates),
//      rebuilt and compared page by page; Acrobat's TouchUp edit marker;
//      white boxes drawn over text; typed-on-top text boxes; invisible text;
//      leftover duplicate objects; signatures with changes after signing;
//      document IDs; duplicate font subsets; JavaScript.
//   3. Concealment: what a white box or pasted patch actually covers — text
//      still in the file underneath it, or (on a scanned page) writing in
//      the scan's pixels — and what was typed on top.
//   4. Leftovers: an earlier copy of a page's drawing still inside the file,
//      unused, compared with what the page shows now.
//   5. Content Credentials (C2PA): the label AI tools such as ChatGPT attach
//      to what they produce, on the file or on an image inside it.
// Every check that passes — or that finds something normal, like filled-in
// form fields or an OCR text layer — is reported in `normal` with a plain
// explanation, so the user knows what's fine as well as what isn't.
// What a check can't see (edits made to a scanned picture before it went
// into the PDF) is reported in `limits`, so "nothing found" isn't read as
// "proven genuine".
// Indicator ideas follow PDFRecon (MIT, github.com/Rasmus-Riis/PDFRecon);
// this is an independent TypeScript implementation on pdf-lib (MIT).

export type ForensicFlag = {
  sev: 'info' | 'warning' | 'critical';
  code: string;
  title: string;
  desc: string;
  pts: number;
};

export type NormalNote = { code: string; title: string; desc: string };

export type RevisionInfo = {
  index: number;               // 1 = original
  producer: string | null;
  modified: string | null;     // ISO, from that version's Info dict
  pagesChanged: number[];      // 1-based, vs the previous version
  pagesAdded: number;
  annotationsAdded: string[];  // annotation subtypes added (FreeText, Stamp, …)
  formFieldsChanged: number;
  signed: boolean;             // this version added a digital signature
  // What the change on each changed page actually was:
  textChanges: { page: number; before: string; after: string }[]; // readable text that changed
  pagesGraphicsOnly: number[]; // drawing changed, text identical
  pagesTagsOnly: number[];     // only accessibility tags / structure markers
  pagesRemoved?: number;       // pages dropped since the previous version
  // Filled-in form values changed in this save (not first-time filling).
  fieldEdits?: { field: string; page: number | null; before: string; after: string }[];
  kind: 'original' | 'content' | 'graphics' | 'structure' | 'markup' | 'form' | 'signature' | 'metadata' | 'credentials' | 'unknown';
  summary: string;
};

// Side-by-side proof for a cover-up: what's hidden underneath and what the
// page shows on top.
export type ForensicEvidence = {
  page: number;                              // 1-based
  rect: [number, number, number, number];    // the cover, in PDF user space
  kind: 'scan' | 'text' | 'typed';           // white box on a scan · white box over text · typed over a scan
  label: string;
  hiddenText?: string;   // text underneath: still in the file, or the scan's OCR layer
  shownText?: string;    // what's written on top
  image?: string;        // PNG data URL of the scan under the cover (only when asked for)
  inkPct?: number;       // share of the covered area with writing in the scan
};

export type ContentCredentials = {
  ai: boolean;
  aiAgent: string | null;
  agents: string[];
  actions: string[];
  sourceTypes: string[];
  when: string | null;
  where: 'file' | 'image';
};

// Where on the page a finding is, in PDF user space (origin bottom-left),
// so the preview can draw a box around it.
export type ForensicRegion = {
  page: number;                              // 1-based
  rect: [number, number, number, number];    // x1, y1, x2, y2
  kind: 'text_changed' | 'text_removed' | 'cover_box' | 'overlay' | 'markup' | 'invisible_text' | 'touchup' | 'drawing_added';
  sev: 'critical' | 'warning' | 'info';
  label: string;
  detail?: string;
};

export type PdfForensics = {
  metadata: {
    creationDate: string | null;
    modificationDate: string | null;
    producer: string | null;
    creator: string | null;
    author: string | null;
    title: string | null;
    subject: string | null;
    keywords: string | null;
    pdfVersion: string | null;
    pageCount: number;
    fileSizeBytes: number;
    xmpCreatorTool?: string | null;
    xmpProducer?: string | null;
  };
  flags: ForensicFlag[];
  normal?: NormalNote[];
  revisions?: RevisionInfo[];
  regions?: ForensicRegion[];
  evidence?: ForensicEvidence[];
  contentCredentials?: ContentCredentials;
  limits?: string[];
  fileSha256?: string;
  summary?: string;
  score: number; // 0-100, higher = more likely tampered
  verdict: 'clean' | 'suspicious' | 'likely_tampered';
};

// Free online editors and desktop editors commonly used to alter documents.
const SUSPICIOUS_EDITORS = [
  'ilovepdf', 'smallpdf', 'pdf24', 'sejda', 'pdfescape', 'dochub', 'pdffiller', 'pdf filler', 'foxit online',
  'lumin pdf', 'deftpdf', 'hipdf', 'nitro online', 'pdf candy', 'pdfcandy', 'soda pdf online', 'pdfelement',
  'lightpdf', 'pdf2go', 'pdfsimpli', 'formswift', 'pdfguru', 'pdf.io', 'sodapdf', 'edit-pdf', 'pdfzorro', 'pdfbuddy',
];

// Software that normally CREATES documents (TMS, office, print-to-PDF).
const LEGITIMATE_PRODUCERS = [
  'microsoft word', 'microsoft office', 'microsoft® word', 'microsoft® office', 'microsoft: print to pdf',
  'adobe indesign', 'adobe illustrator', 'quickbooks', 'latex', 'pdftex', 'wkhtmltopdf', 'prince', 'weasyprint',
  'chromium', 'skia/pdf', 'mac os', 'quartz', 'reportlab', 'itext', 'aspose', 'telerik', 'crystal reports',
  'jasperreports', 'dompdf', 'tcpdf', 'fpdf', 'mpdf', 'pdfsharp', 'apache fop', 'libreoffice', 'openoffice',
  'mcleod', 'tmw', 'truckbase', 'rose rocket', 'tai software', 'prophesy', 'axon', 'transflo', 'truckingoffice',
  'dispatchware', 'docusign', 'adobe sign', 'acord',
];

// Programming libraries. Brokers' systems and PDF apps don't save files
// with these; scripts do, including the ones AI chat assistants (ChatGPT
// and others) run when asked to edit a PDF.
const SCRIPT_TOOLS = ['pypdf', 'pikepdf', 'pymupdf', 'pdfrw', 'img2pdf', 'borb'];

const MAX_REVISIONS = 8;
const MAX_PAGES_HASHED = 40;

// ---------- small helpers ----------

function toIso(d: Date | undefined | null): string | null {
  if (!d || isNaN(d.getTime())) return null;
  return d.toISOString();
}

// pdf-lib's getCreationDate/getModificationDate throw on a date string
// without the "D:" form (some generators) and on encrypted files, whose Info
// strings stay encrypted. That threw the whole check; treat it as no date.
function safeDate(read: () => Date | undefined): string | null {
  try { return toIso(read() ?? null); } catch { return null; }
}

function getText(getter: () => string | undefined): string | null {
  try {
    const v = getter();
    if (v == null) return null;
    const s = String(v).trim();
    return s || null;
  } catch {
    return null;
  }
}

function sha(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function latin1(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
}

function decodeStream(obj: unknown): Uint8Array | null {
  try {
    if (obj instanceof PDFRawStream) return decodePDFRawStream(obj).decode();
    if (obj instanceof PDFStream) return (obj as any).getUnencodedContents?.() ?? (obj as any).getContents?.() ?? null;
  } catch { /* unsupported filter or encrypted */ }
  return null;
}

function nameOf(v: unknown): string | null {
  return v instanceof PDFName ? v.decodeText() : null;
}

function textOf(v: unknown): string | null {
  if (v instanceof PDFString || v instanceof PDFHexString) {
    try { return v.decodeText(); } catch { return null; }
  }
  return null;
}

function editorHit(s: string | null | undefined): string | null {
  if (!s) return null;
  const low = s.toLowerCase();
  return SUSPICIOUS_EDITORS.find((e) => low.includes(e)) || null;
}

function isLegitProducer(s: string | null | undefined): boolean {
  if (!s) return false;
  const low = s.toLowerCase();
  return LEGITIMATE_PRODUCERS.some((p) => low.includes(p));
}

function fmtDate(iso: string | null): string {
  return iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : 'an unknown date';
}

function pageList(pages: number[]): string {
  if (pages.length === 1) return `page ${pages[0]}`;
  return `pages ${pages.slice(0, 5).join(', ')}${pages.length > 5 ? '…' : ''}`;
}

// ---------- raw byte scan (works even when pdf-lib can't parse) ----------

type RawScan = {
  eofEnds: number[];          // byte offset just after each %%EOF
  linearized: boolean;
  objCounts: Map<string, number>;
  genAbove0: number;
  signatures: { coveredEnd: number }[];
  hasJavaScript: boolean;
  // Every script is a fillable form's built-in formatting call (AFNumber_
  // Format, AFDate_FormatEx…), which Acrobat writes into ordinary forms.
  formScriptsOnly: boolean;
  encrypted: boolean;
  touchUpRaw: boolean;
  xmpPackets: string[];
  c2paAt: number[];           // byte offsets of Content Credentials (C2PA) markers
};

// The literal strings after each /JS key (a script's source). PDF allows
// balanced parentheses inside a literal unescaped, as Acrobat writes
// "AFNumber_Format(2, 0, 0, 0, "", true);", so this counts nesting.
// `other`: a script given as a hex string or an indirect object, which
// isn't readable here.
function jsLiteralBodies(s: string, max = 200): { bodies: string[]; other: boolean } {
  const bodies: string[] = [];
  let other = false;
  let at = s.indexOf('/JS');
  while (at !== -1 && bodies.length < max) {
    let i = at + 3;
    if (/[A-Za-z0-9]/.test(s[i] || '')) { at = s.indexOf('/JS', i); continue; } // a longer name
    while (i < s.length && /\s/.test(s[i])) i++;
    if (s[i] === '(') {
      let depth = 0;
      let out = '';
      for (let j = i; j < s.length && j < i + 4000; j++) {
        const c = s[j];
        if (c === '\\') { const n = s[j + 1] || ''; out += n === 'n' || n === 'r' || n === 't' ? ' ' : n; j++; continue; }
        if (c === '(') { depth += 1; if (depth === 1) continue; }
        else if (c === ')') { depth -= 1; if (depth === 0) break; }
        out += c;
      }
      bodies.push(out);
    } else {
      other = true;
    }
    at = s.indexOf('/JS', i);
  }
  return { bodies, other };
}

function scanRaw(buf: Buffer): RawScan {
  const s = buf.toString('latin1');
  const eofEnds: number[] = [];
  for (const m of Array.from(s.matchAll(/%%EOF/g))) eofEnds.push((m.index as number) + 5);
  const objCounts = new Map<string, number>();
  let genAbove0 = 0;
  for (const m of Array.from(s.matchAll(/(?:^|[\r\n\s])(\d{1,7})\s+(\d{1,5})\s+obj\b/g))) {
    const key = `${m[1]} ${m[2]}`;
    objCounts.set(key, (objCounts.get(key) || 0) + 1);
    if (m[2] !== '0') genAbove0 += 1;
  }
  const signatures = Array.from(s.matchAll(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g))
    .map((m) => ({ coveredEnd: Number(m[3]) + Number(m[4]) }))
    .filter((x) => x.coveredEnd > 0);
  const xmpPackets = Array.from(s.matchAll(/<x:xmpmeta[\s\S]*?<\/x:xmpmeta>/g)).map((m) => m[0]);
  const js = jsLiteralBodies(s);
  const formScriptsOnly = js.bodies.length > 0 && !js.other && js.bodies.every((body) =>
    body.split(';').map((t) => t.trim()).filter(Boolean).every((stmt) => /^AF[A-Za-z]+_[A-Za-z]+\s*\([\s\S]*\)$/.test(stmt)));
  return {
    formScriptsOnly,
    eofEnds,
    linearized: /\/Linearized\s/.test(s.slice(0, 2048)),
    objCounts,
    genAbove0,
    signatures,
    hasJavaScript: /\/JavaScript\b|\/JS\s*[(<\[]|\/JS\s+\d+\s+\d+\s+R/.test(s),
    encrypted: /\/Encrypt\s+(\d+\s+\d+\s+R|<<)/.test(s),
    touchUpRaw: /TouchUp_TextEdit/.test(s),
    xmpPackets,
    c2paAt: Array.from(s.matchAll(/\/C2PA_Manifest\b|\/application#2Fc2pa\b|\(application\/c2pa\)/g)).map((m) => m.index as number).slice(0, 20),
  };
}

// ---------- XMP ----------

type Xmp = {
  createDate?: string; modifyDate?: string; creatorTool?: string; producer?: string;
  documentId?: string; instanceId?: string;
  history: { action: string; agent?: string; when?: string }[];
};

function xmpField(x: string, tag: string): string | undefined {
  const attr = x.match(new RegExp(`${tag}="([^"]*)"`));
  if (attr) return attr[1].trim() || undefined;
  const el = x.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  if (!el) return undefined;
  return el[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || undefined;
}

function parseXmp(x: string): Xmp {
  const history: Xmp['history'] = [];
  const hist = x.match(/<xmpMM:History>([\s\S]*?)<\/xmpMM:History>/);
  if (hist) {
    for (const li of Array.from(hist[1].matchAll(/<rdf:li\b([\s\S]*?)(?:\/>|<\/rdf:li>)/g))) {
      const body = li[1];
      const get = (k: string) => (body.match(new RegExp(`stEvt:${k}="([^"]*)"`)) || body.match(new RegExp(`<stEvt:${k}>([^<]*)</stEvt:${k}>`)))?.[1];
      const action = get('action');
      if (action) history.push({ action, agent: get('softwareAgent'), when: get('when') });
    }
  }
  return {
    createDate: xmpField(x, 'xmp:CreateDate'),
    modifyDate: xmpField(x, 'xmp:ModifyDate'),
    creatorTool: xmpField(x, 'xmp:CreatorTool'),
    producer: xmpField(x, 'pdf:Producer'),
    documentId: xmpField(x, 'xmpMM:DocumentID'),
    instanceId: xmpField(x, 'xmpMM:InstanceID'),
    history,
  };
}

// ---------- page content ----------

type PageScan = {
  streams: string[];           // decoded content streams, in drawing order
  hash: string;
  textSig: string;             // every text string drawn, raw, in order
  textBag: string;             // the same strings ignoring order (reordering ≠ editing)
  text: string;                // the readable part of it, for showing what changed
  drawSig: string;             // drawing with tags/structure markers and spacing removed
  annots: string[];            // annotation subtypes
  annotRects: { sub: string; rect: [number, number, number, number] | null; contents: string }[];
  freeTextContents: string[];
  type0Fonts: Set<string>;     // font resource names that use 2-byte codes
  toUnicode: Map<string, Map<number, string>>; // font resource name → code → text
  hasImage: boolean;
  // Form XObjects the page draws (flattened fields, stamps, reused blocks):
  // their own content streams, which the page stream only references.
  xobjSig: string;
  xobjTextSig: string;
  xobjText: string;
  fonts: string[];             // BaseFont names
  width: number;
  height: number;
  images: Map<string, PDFRawStream>;   // image XObjects by resource name
  maskedImages: Set<string>;           // images with transparency (signatures, logos)
  gstates: Map<string, { ca?: number; normal?: boolean }>; // fill opacity and blend mode by name
};

function pageStreams(doc: PDFDocument, page: any): string[] {
  const out: string[] = [];
  try {
    const contents = page.node.Contents();
    const items = contents instanceof PDFArray ? contents.asArray() : contents ? [contents] : [];
    for (const it of items) {
      const obj = it instanceof PDFRef ? doc.context.lookup(it) : it;
      const bytes = decodeStream(obj);
      if (bytes) out.push(latin1(bytes));
    }
  } catch { /* unreadable */ }
  return out;
}

// A font's ToUnicode CMap (bfchar / bfrange): what each character code
// means as text. Lets us read text in embedded subset fonts, which is how
// Word, Acrobat and most generators write PDFs.
function utf16(hex: string): string {
  let out = '';
  for (let i = 0; i + 4 <= hex.length; i += 4) out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
  if (hex.length % 4 === 2) out += String.fromCharCode(parseInt(hex.slice(-2), 16));
  return out;
}
function parseToUnicode(cmap: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const block of Array.from(cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g))) {
    for (const m of Array.from(block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g))) map.set(parseInt(m[1], 16), utf16(m[2]));
  }
  for (const block of Array.from(cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g))) {
    for (const m of Array.from(block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<([0-9A-Fa-f]*)>|\[([^\]]*)\])/g))) {
      const lo = parseInt(m[1], 16), hi = Math.min(parseInt(m[2], 16), parseInt(m[1], 16) + 2000);
      if (m[4] != null) {
        const dst = m[4];
        const head = dst.slice(0, -4), tail = parseInt(dst.slice(-4) || '0', 16);
        for (let c = lo; c <= hi; c++) map.set(c, utf16(head + (tail + c - lo).toString(16).padStart(4, '0')));
      } else if (m[5] != null) {
        Array.from(m[5].matchAll(/<([0-9A-Fa-f]*)>/g)).forEach((d, i) => { if (lo + i <= hi) map.set(lo + i, utf16(d[1])); });
      }
    }
  }
  return map;
}

function scanPage(doc: PDFDocument, page: any): PageScan {
  const streams = pageStreams(doc, page);
  const annots: string[] = [];
  const annotRects: PageScan['annotRects'] = [];
  const freeTextContents: string[] = [];
  const type0Fonts = new Set<string>();
  const toUnicode = new Map<string, Map<number, string>>();
  let hasImage = false;
  const fonts: string[] = [];
  const formStreams: string[] = [];
  let formBytes = 0;
  const images = new Map<string, PDFRawStream>();
  const maskedImages = new Set<string>();
  const gstates = new Map<string, { ca?: number; normal?: boolean }>();
  try {
    const arr = page.node.Annots();
    for (const ref of arr ? arr.asArray() : []) {
      const a = (ref instanceof PDFRef ? doc.context.lookup(ref) : ref) as PDFDict;
      if (!(a instanceof PDFDict)) continue;
      const sub = nameOf(a.get(PDFName.of('Subtype'))) || 'Unknown';
      annots.push(sub);
      const contents = (textOf(a.get(PDFName.of('Contents'))) || '').slice(0, 120);
      if (sub === 'FreeText') freeTextContents.push(contents);
      let rect: [number, number, number, number] | null = null;
      try {
        const r = a.lookup(PDFName.of('Rect'));
        const nums = r instanceof PDFArray ? r.asArray().map((v: any) => Number(v?.asNumber?.() ?? NaN)) : [];
        if (nums.length === 4 && nums.every(isFinite)) rect = [Math.min(nums[0], nums[2]), Math.min(nums[1], nums[3]), Math.max(nums[0], nums[2]), Math.max(nums[1], nums[3])];
      } catch { /* no rect */ }
      annotRects.push({ sub, rect, contents });
    }
  } catch { /* none */ }
  try {
    const res = page.node.Resources();
    const xo = res?.lookup(PDFName.of('XObject'));
    if (xo instanceof PDFDict) {
      for (const [k, v] of xo.entries()) {
        const o = v instanceof PDFRef ? doc.context.lookup(v) : v;
        const dict = o instanceof PDFStream ? o.dict : null;
        const sub = dict ? nameOf(dict.get(PDFName.of('Subtype'))) : null;
        if (sub === 'Image') hasImage = true;
        if (sub === 'Image' && o instanceof PDFRawStream && dict) {
          const resName = k.asString().replace(/^\//, '');
          images.set(resName, o);
          const im = dict.lookup(PDFName.of('ImageMask'));
          if (dict.get(PDFName.of('SMask')) || dict.get(PDFName.of('Mask')) || dict.get(PDFName.of('SMaskInData')) || (im instanceof PDFBool && im.asBoolean())) maskedImages.add(resName);
        }
        // Edits inside a form XObject leave the page's own stream untouched.
        if (sub === 'Form' && formBytes < 2_000_000) {
          const bytes = decodeStream(o);
          if (bytes) { formBytes += bytes.length; formStreams.push(latin1(bytes)); }
        }
      }
    }
    const eg = res?.lookup(PDFName.of('ExtGState'));
    if (eg instanceof PDFDict) {
      for (const [k, v] of eg.entries()) {
        const g = v instanceof PDFRef ? doc.context.lookup(v) : v;
        if (!(g instanceof PDFDict)) continue;
        const ca = g.lookup(PDFName.of('ca'));
        const bmRaw = g.lookup(PDFName.of('BM'));
        const bm = bmRaw instanceof PDFArray ? nameOf(bmRaw.lookup(0)) : nameOf(bmRaw);
        gstates.set(k.asString().replace(/^\//, ''), {
          ...(ca instanceof PDFNumber ? { ca: ca.asNumber() } : {}),
          ...(bm ? { normal: bm === 'Normal' || bm === 'Compatible' } : {}),
        });
      }
    }
    const fd = res?.lookup(PDFName.of('Font'));
    if (fd instanceof PDFDict) {
      for (const [k, v] of fd.entries()) {
        const f = v instanceof PDFRef ? doc.context.lookup(v) : v;
        if (f instanceof PDFDict) {
          const base = nameOf(f.get(PDFName.of('BaseFont')));
          if (base) fonts.push(base);
          const resName = k.asString().replace(/^\//, '');
          if (nameOf(f.get(PDFName.of('Subtype'))) === 'Type0') type0Fonts.add(resName);
          try {
            const bytes = decodeStream(f.lookup(PDFName.of('ToUnicode')));
            if (bytes) { const m = parseToUnicode(latin1(bytes)); if (m.size) toUnicode.set(resName, m); }
          } catch { /* no map */ }
        }
      }
    }
  } catch { /* none */ }
  if (!hasImage && streams.some((s) => /\bBI\b[\s\S]*?\bID\b/.test(s))) hasImage = true; // inline image
  let width = 612, height = 792;
  try { const sz = page.getSize(); width = sz.width; height = sz.height; } catch { /* default letter */ }
  const joined = streams.join('\n');
  const runs = textRuns(joined);
  const formJoined = formStreams.join('\n');
  const formRuns = formJoined ? textRuns(formJoined) : [];
  return {
    streams, hash: sha(joined),
    xobjSig: formJoined ? sha(formJoined) : '',
    xobjTextSig: formRuns.length ? sha(formRuns.map((r) => r.raw).join('\u0001')) : '',
    xobjText: formRuns.map((r) => r.text).join(''),
    textSig: sha(runs.map((r) => r.raw).join('\u0001')),
    textBag: sha(runs.map((r) => r.raw).sort().join('\u0001')),
    text: runs.map((r) => r.text).join(''),
    // What gets painted (shapes, fills, images) as an unordered set. Tagging
    // tools reorder commands and re-write colour/positioning state without
    // changing what's drawn; a new box, line or image still shows.
    drawSig: sha(drawStatements(stripStructure(joined)).filter(isPaintStatement).sort().join('\n')),
    annots, annotRects, freeTextContents, type0Fonts, toUnicode, hasImage, fonts, width, height,
    images, maskedImages, gstates,
  };
}

// ---------- page layout (where things are drawn) ----------

type Mat = [number, number, number, number, number, number];
type Box = [number, number, number, number];
// `seq` is the drawing order across runs, rectangles and images: what's
// drawn later sits on top. `lum` is the fill brightness (0 black – 1 white;
// null for patterns), `opaque` means it hides what's under it (no
// transparency, normal blending).
type LaidRun = { raw: string; text: string; box: Box; invisible: boolean; touchup: boolean; white?: boolean; seq: number };
type LaidRect = { key: string; box: Box; white: boolean; filled: boolean; lum: number | null; opaque: boolean; seq: number };
type LaidImage = { key: string; box: Box; name: string; ctm: Mat; seq: number; opaque: boolean };
type Layout = { runs: LaidRun[]; rects: LaidRect[]; images: LaidImage[] };

const IDENTITY: Mat = [1, 0, 0, 1, 0, 0];
const mul = (m: Mat, n: Mat): Mat => [
  m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
];
function boxOf(m: Mat, x1: number, y1: number, x2: number, y2: number): Box {
  const pts = [[x1, y1], [x2, y1], [x2, y2], [x1, y2]].map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

function literalBody(tok: string): string {
  // \ + end-of-line (CR, LF or CRLF) is a line continuation: no character.
  return tok.slice(1, -1).replace(/\\(\r\n?|\n|[nrtbf()\\]|[0-7]{1,3})/g, (_x, e) =>
    /^[0-7]+$/.test(e) ? String.fromCharCode(parseInt(e, 8)) : /^[\r\n]/.test(e) ? '' : ({ n: '\n', r: '', t: ' ', b: '', f: '' } as Record<string, string>)[e] ?? e);
}

const layoutCache = new WeakMap<PageScan, Layout>();

// A small content-stream interpreter: tracks the transformation and text
// matrices so each text string, rectangle and image gets a page position.
// Glyph widths are estimated (half an em), which is close enough to draw a
// highlight around a value.
function layoutOf(page: PageScan): Layout {
  const hit = layoutCache.get(page);
  if (hit) return hit;
  const out: Layout = { runs: [], rects: [], images: [] };
  const content = page.streams.join('\n').replace(/\bBI\b[\s\S]*?\bID\b[\s\S]*?\bEI\b/g, ' __INLINE_IMAGE__ ');
  type GS = { ctm: Mat; white: boolean; lum: number | null; alpha: number; normal: boolean; Tr: number; font: string; Tfs: number; TL: number; Th: number; Tc: number; Trise: number };
  let gs: GS = { ctm: IDENTITY, white: false, lum: 0, alpha: 1, normal: true, Tr: 0, font: '', Tfs: 12, TL: 0, Th: 1, Tc: 0, Trise: 0 };
  let seq = 0;
  const opaque = () => gs.alpha >= 0.95 && gs.normal;
  const rgbLum = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b;
  const cmykLum = (c: number, m: number, y: number, k: number) => rgbLum((1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k));
  const stack: GS[] = [];
  let Tm: Mat = IDENTITY, Tlm: Mat = IDENTITY;
  let pending: { key: string; box: Box }[] = [];
  // Rectangles drawn as paths (m … l … h) rather than with `re`, as pdf-lib
  // and some editors do: one point list per subpath, in page space.
  let subpaths: [number, number][][] = [];
  const at = (x: number, y: number): [number, number] => [gs.ctm[0] * x + gs.ctm[2] * y + gs.ctm[4], gs.ctm[1] * x + gs.ctm[3] * y + gs.ctm[5]];
  const pathRects = (): { key: string; box: Box }[] => subpaths.flatMap((pts) => {
    if (pts.length < 3 || pts.length > 40) return [];
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const box: Box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    const bw = box[2] - box[0], bh = box[3] - box[1];
    if (!(bw > 0.5 && bh > 0.5)) return [];
    // Filled area close to its bounding box: a rectangle (corners may be rounded).
    let a = 0;
    for (let i = 0; i < pts.length; i++) { const p = pts[i], n = pts[(i + 1) % pts.length]; a += p[0] * n[1] - n[0] * p[1]; }
    return Math.abs(a) / 2 >= 0.85 * bw * bh ? [{ key: `path ${box.map((v) => v.toFixed(1)).join(' ')}`, box }] : [];
  });
  let touchupNext = false;
  let ops: string[] = [];
  let depth = 0;
  let arr: string[] | null = null;       // array being read
  let lastArr: string[] | null = null;   // last complete array operand (for TJ)

  const show = (tok: string) => {
    // The string's bytes, then character codes (2 bytes each for Type0 fonts).
    let bytes = '';
    if (tok.startsWith('(')) bytes = literalBody(tok);
    else {
      const hex = tok.slice(1, -1).replace(/\s+/g, '');
      for (let i = 0; i < hex.length; i += 2) bytes += String.fromCharCode(parseInt(hex.slice(i, i + 2).padEnd(2, '0'), 16));
    }
    const wide = page.type0Fonts.has(gs.font);
    const codes: number[] = [];
    for (let i = 0; i < bytes.length; i += wide ? 2 : 1) codes.push(wide ? (bytes.charCodeAt(i) << 8) | (bytes.charCodeAt(i + 1) || 0) : bytes.charCodeAt(i));
    const n = codes.length;
    const cmap = page.toUnicode.get(gs.font);
    let text = '';
    if (cmap) {
      const parts = codes.map((c) => cmap.get(c));
      text = parts.every((x) => x != null) ? parts.join('') : '';
    } else if (!wide && /^[\x20-\x7E\u00A0-\u00FF\n]*$/.test(bytes)) {
      text = bytes;
    }
    const advance = n * (0.5 * gs.Tfs + gs.Tc) * gs.Th;
    const m = mul(Tm, gs.ctm);
    const box = boxOf(m, 0, gs.Trise - 0.22 * gs.Tfs, Math.max(advance, 0.3 * gs.Tfs), gs.Trise + 0.9 * gs.Tfs);
    out.runs.push({ raw: tok.startsWith('<') ? `<${tok.slice(1, -1).replace(/\s+/g, '')}>` : tok, text, box, invisible: gs.Tr === 3 || gs.Tr === 7, touchup: touchupNext, white: gs.white, seq: seq++ });
    Tm = mul([1, 0, 0, 1, advance, 0], Tm);
  };
  const nextLine = (tx: number, ty: number) => { Tlm = mul([1, 0, 0, 1, tx, ty], Tlm); Tm = Tlm; };
  const num = (i: number) => Number(ops[ops.length - i]);

  const re = /\((?:\\[\s\S]|[^\\)])*\)|<<|>>|<[0-9A-Fa-f\s]*>|\[|\]|\/[^\s/<>\[\]()%]+|[-+]?(?:\d+\.?\d*|\.\d+)|[A-Za-z'"_][A-Za-z0-9*'"_]*|%[^\r\n]*/g;
  for (const mt of Array.from(content.matchAll(re))) {
    const t = mt[0];
    if (t.startsWith('%')) continue;
    if (t === '<<') { depth += 1; continue; }
    if (t === '>>') { depth = Math.max(0, depth - 1); continue; }
    if (depth > 0) continue; // inline dictionaries (marked-content properties)
    if (t === '[') { arr = []; continue; }
    if (t === ']') { lastArr = arr || []; arr = null; ops.push('__ARRAY__'); continue; }
    if (arr) { arr.push(t); continue; }
    if (!/^[A-Za-z'"_]/.test(t) || /^(true|false|null)$/.test(t)) { ops.push(t); continue; }
    const op = t;
    try {
      switch (op) {
        case 'q': stack.push({ ...gs }); break;
        case 'Q': gs = stack.pop() || gs; break;
        case 'cm': gs.ctm = mul([num(6), num(5), num(4), num(3), num(2), num(1)], gs.ctm); break;
        case 'rg': gs.white = num(3) === 1 && num(2) === 1 && num(1) === 1; gs.lum = rgbLum(num(3), num(2), num(1)); break;
        case 'g': gs.white = num(1) === 1; gs.lum = num(1); break;
        case 'k': gs.white = num(4) === 0 && num(3) === 0 && num(2) === 0 && num(1) === 0; gs.lum = cmykLum(num(4), num(3), num(2), num(1)); break;
        case 'sc': case 'scn': {
          const vals = ops.filter((o) => !o.startsWith('/')).map(Number).filter((x) => isFinite(x));
          gs.white = vals.length > 0 && (vals.length === 4 ? vals.every((v) => v === 0) : vals.every((v) => v === 1));
          gs.lum = ops.some((o) => o.startsWith('/')) ? null // a pattern
            : vals.length === 1 ? vals[0] : vals.length === 3 ? rgbLum(vals[0], vals[1], vals[2]) : vals.length === 4 ? cmykLum(vals[0], vals[1], vals[2], vals[3]) : null;
          break;
        }
        case 'cs': gs.white = false; gs.lum = 0; break;
        case 'gs': {
          const st = page.gstates.get(String(ops[ops.length - 1] || '').replace(/^\//, ''));
          if (st?.ca != null) gs.alpha = st.ca;
          if (st?.normal != null) gs.normal = st.normal;
          break;
        }
        case 're': {
          const [x, y, w, h] = [num(4), num(3), num(2), num(1)];
          pending.push({ key: `${ops.slice(-4).join(' ')}`, box: boxOf(gs.ctm, x, y, x + w, y + h) });
          break;
        }
        case 'm': subpaths.push([at(num(2), num(1))]); break;
        case 'l': case 'c': case 'v': case 'y': subpaths[subpaths.length - 1]?.push(at(num(2), num(1))); break;
        case 'f': case 'F': case 'f*': case 'B': case 'B*': case 'b': case 'b*':
          for (const r of [...pending, ...pathRects()]) out.rects.push({ key: r.key, box: r.box, white: gs.white, filled: true, lum: gs.lum, opaque: opaque(), seq: seq++ });
          pending = []; subpaths = []; break;
        case 'S': case 's':
          for (const r of pending) out.rects.push({ key: r.key, box: r.box, white: false, filled: false, lum: null, opaque: false, seq: seq++ });
          pending = []; subpaths = []; break;
        case 'n': pending = []; subpaths = []; break;
        case 'Do': out.images.push({ key: `${ops[ops.length - 1]} ${gs.ctm.map((v) => v.toFixed(1)).join(' ')}`, box: boxOf(gs.ctm, 0, 0, 1, 1), name: String(ops[ops.length - 1] || '').replace(/^\//, ''), ctm: gs.ctm, seq: seq++, opaque: opaque() }); break;
        case '__INLINE_IMAGE__': out.images.push({ key: `inline ${gs.ctm.map((v) => v.toFixed(1)).join(' ')}`, box: boxOf(gs.ctm, 0, 0, 1, 1), name: '', ctm: gs.ctm, seq: seq++, opaque: opaque() }); break;
        case 'BT': Tm = IDENTITY; Tlm = IDENTITY; break;
        case 'ET': touchupNext = false; break; // the edit marker covers one text block
        case 'Tf': gs.font = String(ops[ops.length - 2] || '').replace(/^\//, ''); gs.Tfs = num(1) || gs.Tfs; break;
        case 'TL': gs.TL = num(1); break;
        case 'Tz': gs.Th = num(1) / 100; break;
        case 'Tc': gs.Tc = num(1); break;
        case 'Ts': gs.Trise = num(1); break;
        case 'Tr': gs.Tr = num(1); break;
        case 'Td': nextLine(num(2), num(1)); break;
        case 'TD': gs.TL = -num(1); nextLine(num(2), num(1)); break;
        case 'Tm': Tlm = [num(6), num(5), num(4), num(3), num(2), num(1)]; Tm = Tlm; break;
        case 'T*': nextLine(0, -gs.TL); break;
        case 'Tj': { const s0 = ops[ops.length - 1]; if (s0) show(s0); break; }
        case "'": { nextLine(0, -gs.TL); const s0 = ops[ops.length - 1]; if (s0) show(s0); break; }
        case '"': { gs.Tc = num(2); nextLine(0, -gs.TL); const s0 = ops[ops.length - 1]; if (s0) show(s0); break; }
        case 'TJ':
          for (const el of lastArr || []) {
            if (el.startsWith('(') || el.startsWith('<')) show(el);
            else if (isFinite(Number(el))) Tm = mul([1, 0, 0, 1, (-Number(el) / 1000) * gs.Tfs * gs.Th, 0], Tm);
          }
          break;
        case 'MP': case 'BDC': case 'BMC': case 'DP':
          if (ops.some((o) => o === '/TouchUp_TextEdit')) touchupNext = true;
          break;
        default: break;
      }
    } catch { /* malformed operands: skip the operator */ }
    ops = [];
    lastArr = null;
  }
  layoutCache.set(page, out);
  return out;
}

// Merge nearby boxes (pieces of the same word or line) into one highlight.
function mergeBoxes(items: { box: Box; text: string }[], max = 12): { box: Box; text: string }[] {
  const sorted = items.slice().sort((a, b) => (b.box[1] - a.box[1]) || (a.box[0] - b.box[0]));
  const out: { box: Box; text: string }[] = [];
  for (const it of sorted) {
    const h = it.box[3] - it.box[1];
    const last = out[out.length - 1];
    if (last) {
      const lh = last.box[3] - last.box[1];
      const overlapY = Math.min(last.box[3], it.box[3]) - Math.max(last.box[1], it.box[1]);
      const gapX = it.box[0] - last.box[2];
      if (overlapY > 0.5 * Math.min(h, lh) && gapX < 1.5 * Math.max(h, lh) && gapX > -Math.max(h, lh) * 20) {
        last.box = [Math.min(last.box[0], it.box[0]), Math.min(last.box[1], it.box[1]), Math.max(last.box[2], it.box[2]), Math.max(last.box[3], it.box[3])];
        last.text = `${last.text}${it.text}`;
        continue;
      }
    }
    out.push({ box: [...it.box] as Box, text: it.text });
  }
  return out.slice(0, max);
}

// One box per spot: an Acrobat "Edit Text" mark on text we already show as
// changed becomes part of that box's label.
function dedupeRegions(list: ForensicRegion[]): ForensicRegion[] {
  const out: ForensicRegion[] = [];
  for (const g of list) {
    const same = out.find((o) => o.page === g.page && overlapRatio(o.rect, g.rect) > 0.8);
    if (same && (g.kind === 'touchup' || same.kind === g.kind)) {
      if (g.kind === 'touchup' && same.kind === 'text_changed' && !same.label.includes('Edit Text')) same.label += ' (Acrobat “Edit Text”)';
      continue;
    }
    out.push({ ...g });
  }
  return out;
}

// Overlap area as a share of the smaller box.
function overlapRatio(a: Box, b: Box): number {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  const small = Math.min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1]));
  return small > 0 ? (w * h) / small : 0;
}

// Runs in `b` that aren't in `a` (as a multiset of exact strings).
function unmatchedRuns(a: LaidRun[], b: LaidRun[]): LaidRun[] {
  const left = new Map<string, number>();
  for (const r of a) left.set(r.raw, (left.get(r.raw) || 0) + 1);
  const out: LaidRun[] = [];
  for (const r of b) {
    const n = left.get(r.raw) || 0;
    if (n > 0) left.set(r.raw, n - 1);
    else out.push(r);
  }
  return out;
}

function sane(box: Box, page: PageScan): boolean {
  const [x1, y1, x2, y2] = box;
  if (![x1, y1, x2, y2].every(isFinite)) return false;
  if (x2 - x1 < 1 || y2 - y1 < 1) return false;
  // Allow for MediaBox offsets; reject boxes clearly off the page.
  return x2 > -page.width && x1 < page.width * 2 && y2 > -page.height && y1 < page.height * 2;
}

// ---------- line-level text comparison ----------
// Editors re-order and re-encode text when they save (Acrobat rewrites the
// whole page for a one-character edit), so versions are compared as lines
// of readable text by position, not as raw strings in stream order.

type Line = { y: number; h: number; box: Box; text: string; norm: string; spans: { run: LaidRun; start: number; end: number }[] };
const linesCache = new WeakMap<PageScan, Line[]>();

function linesOf(page: PageScan): Line[] {
  const hit = linesCache.get(page);
  if (hit) return hit;
  const runs = layoutOf(page).runs.slice().sort((a, b) => (b.box[1] - a.box[1]) || (a.box[0] - b.box[0]));
  const groups: LaidRun[][] = [];
  for (const r of runs) {
    const h = r.box[3] - r.box[1];
    const g = groups.find((x) => Math.abs(x[0].box[1] - r.box[1]) <= Math.max(1.5, 0.25 * h));
    if (g) g.push(r); else groups.push([r]);
  }
  const out: Line[] = groups.map((g) => {
    g.sort((a, b) => a.box[0] - b.box[0]);
    const readable = g.every((r) => r.text || !r.raw.replace(/[()<>\s]/g, ''));
    let text = '';
    const spans: Line['spans'] = [];
    g.forEach((r, i) => {
      const h = r.box[3] - r.box[1];
      if (i > 0 && r.box[0] - g[i - 1].box[2] > 0.25 * h && !/\s$/.test(text)) text += ' ';
      const piece = readable ? r.text : r.raw;
      spans.push({ run: r, start: text.length, end: text.length + piece.length });
      text += piece;
    });
    const box: Box = [Math.min(...g.map((r) => r.box[0])), Math.min(...g.map((r) => r.box[1])), Math.max(...g.map((r) => r.box[2])), Math.max(...g.map((r) => r.box[3]))];
    return { y: g[0].box[1], h: box[3] - box[1], box, text: text.replace(/\s+/g, ' '), norm: (readable ? '' : 'raw:') + text.replace(/\s+/g, ''), spans };
  }).filter((l) => l.norm && l.norm !== 'raw:');
  linesCache.set(page, out);
  return out;
}

// Where two strings differ, widened to whole words, with offsets.
function diffSpan(a: string, b: string): { before: string; after: string; aStart: number; aEnd: number; bStart: number; bEnd: number } {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  let s = i; while (s > 0 && /\S/.test(a[s - 1]) && i - s < 24) s--;
  let e = 0; while (e < j && /\S/.test(a[a.length - j + e]) && e < 24) e++;
  const aEnd = a.length - j + e, bEnd = b.length - j + e;
  return { before: a.slice(s, aEnd).trim(), after: b.slice(s, bEnd).trim(), aStart: s, aEnd, bStart: s, bEnd };
}

function spanBox(line: Line, start: number, end: number): Box {
  const hit = line.spans.filter((x) => x.end > start && x.start < Math.max(end, start + 1));
  if (!hit.length) return line.box;
  return [Math.min(...hit.map((x) => x.run.box[0])), Math.min(...hit.map((x) => x.run.box[1])), Math.max(...hit.map((x) => x.run.box[2])), Math.max(...hit.map((x) => x.run.box[3]))];
}

type TextChange = { kind: 'changed' | 'added' | 'removed'; before: string; after: string; boxOld?: Box; boxNew?: Box };

// Lines in the new version that aren't in the old one, paired by position.
function lineDiff(a: PageScan, b: PageScan): TextChange[] {
  const la = linesOf(a), lb = linesOf(b);
  const left = new Map<string, number>();
  for (const l of la) left.set(l.norm, (left.get(l.norm) || 0) + 1);
  const newOnly: Line[] = [];
  for (const l of lb) {
    const n = left.get(l.norm) || 0;
    if (n > 0) left.set(l.norm, n - 1); else newOnly.push(l);
  }
  const right = new Map<string, number>();
  for (const l of lb) right.set(l.norm, (right.get(l.norm) || 0) + 1);
  const oldOnly: Line[] = [];
  for (const l of la) {
    const n = right.get(l.norm) || 0;
    if (n > 0) right.set(l.norm, n - 1); else oldOnly.push(l);
  }
  const out: TextChange[] = [];
  const used = new Set<Line>();
  for (const nl of newOnly) {
    let best: Line | null = null, bestD = Infinity;
    for (const ol of oldOnly) {
      if (used.has(ol)) continue;
      const d = Math.abs(ol.y - nl.y);
      if (d <= Math.max(3, 0.6 * nl.h) && d < bestD) { best = ol; bestD = d; }
    }
    if (best) {
      used.add(best);
      const d = diffSpan(best.text, nl.text);
      out.push({ kind: 'changed', before: d.before, after: d.after, boxOld: spanBox(best, d.aStart, d.aEnd), boxNew: spanBox(nl, d.bStart, d.bEnd) });
    } else {
      out.push({ kind: 'added', before: '', after: nl.text, boxNew: nl.box });
    }
  }
  for (const ol of oldOnly) if (!used.has(ol)) out.push({ kind: 'removed', before: ol.text, after: '', boxOld: ol.box });
  return out;
}
const lineDiffCache = new WeakMap<PageScan, WeakMap<PageScan, TextChange[]>>();
function lineDiffCached(a: PageScan, b: PageScan): TextChange[] {
  let m = lineDiffCache.get(a);
  if (!m) { m = new WeakMap(); lineDiffCache.set(a, m); }
  let v = m.get(b);
  if (!v) { v = lineDiff(a, b); m.set(b, v); }
  return v;
}
const readableOnly = (t: string) => !t.startsWith('raw:') && !/^[()<>0-9A-Fa-f\s]*$/.test(t) ? t : '';

// Text strings drawn inside BT…ET blocks. `raw` is exact (any change shows);
// `text` is the readable form when the font encoding is plain (literal
// strings or single-byte hex) — CID fonts stay unreadable but still compare.
function textRuns(content: string): { raw: string; text: string }[] {
  const out: { raw: string; text: string }[] = [];
  for (const block of Array.from(content.matchAll(/\bBT\b([\s\S]*?)\bET\b/g))) {
    for (const m of Array.from(block[1].matchAll(/\((?:\\[\s\S]|[^\\)])*\)|(?<!<)<([0-9A-Fa-f\s]+)>(?!>)/g))) {
      if (m[0].startsWith('(')) {
        const body = m[0].slice(1, -1).replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_x, e) =>
          /^[0-7]+$/.test(e) ? String.fromCharCode(parseInt(e, 8)) : ({ n: '\n', r: '', t: ' ', b: '', f: '' } as Record<string, string>)[e] ?? e);
        out.push({ raw: m[0], text: /^[\x20-\x7E\u00A0-\u00FF\n]*$/.test(body) ? body : '' });
      } else {
        const hex = (m[1] || '').replace(/\s+/g, '');
        let decoded = '';
        if (hex.length % 2 === 0) {
          for (let i = 0; i < hex.length; i += 2) decoded += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
        }
        out.push({ raw: `<${hex}>`, text: /^[\x20-\x7E]*$/.test(decoded) ? decoded : '' });
      }
    }
  }
  return out;
}

// Remove tagged-PDF / structure markers (BDC…EMC, BMC, MP, DP) and spacing,
// so adding accessibility tags isn't mistaken for changing the page.
function stripStructure(content: string): string {
  return content
    .replace(/\/[^\s/<>\[\]()]+\s*(?:<<(?:[^<>]|<<[^<>]*>>)*>>|\/[^\s/<>\[\]()]+)?\s*(?:BDC|BMC|MP|DP)\b/g, ' ')
    .replace(/\bEMC\b/g, ' ')
    .replace(/%[^\n\r]*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Split a content stream into drawing statements ("operands operator").
function drawStatements(content: string): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let depth = 0;
  const re = /\((?:\\[\s\S]|[^\\)])*\)|<<|>>|<[0-9A-Fa-f\s]*>|\[|\]|\/[^\s/<>\[\]()%]+|[-+]?(?:\d+\.?\d*|\.\d+)|[A-Za-z'"][A-Za-z0-9*'"]*/g;
  for (const m of Array.from(content.matchAll(re))) {
    const t = m[0];
    if (t === '[' || t === '<<') { depth += 1; cur.push(t); continue; }
    if (t === ']' || t === '>>') { depth = Math.max(0, depth - 1); cur.push(t); continue; }
    if (depth === 0 && /^[A-Za-z'"]/.test(t) && !/^(true|false|null)$/.test(t)) {
      cur.push(t);
      out.push(cur.join(' '));
      cur = [];
      continue;
    }
    cur.push(t);
  }
  return out;
}

// Path construction, painting, images and shadings. Graphics state (colour,
// line width, q/Q, cm) and text positioning are left out: Acrobat re-emits
// those freely when it re-saves or tags a page.
const PAINT_OPS = new Set(['m', 'l', 'c', 'v', 'y', 'h', 're', 'f', 'F', 'f*', 'S', 's', 'B', 'B*', 'b', 'b*', 'Do', 'sh']);
function isPaintStatement(statement: string): boolean {
  return PAINT_OPS.has(statement.slice(statement.lastIndexOf(' ') + 1));
}

// The part of the readable text that differs: common start and end trimmed.
function textDelta(a: string, b: string): { before: string; after: string } | null {
  if (!a && !b) return null;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  const clip = (x: string) => x.replace(/\s+/g, ' ').trim().slice(0, 80);
  // Widen to whole words for context.
  let s = i; while (s > 0 && /\S/.test(a[s - 1] || '') && i - s < 20) s--;
  let e = 0; while (e < j && /\S/.test(a[a.length - j + e] || '') && e < 20) e++; // shared tail: same in both
  const before = clip(a.slice(s, a.length - j + e));
  const after = clip(b.slice(s, b.length - j + e));
  return before || after ? { before, after } : null;
}

const TEXT_OP = /\b(Tj|TJ|'|")\s/;
// White fill colour (RGB 1 1 1, gray 1, or CMYK 0 0 0 0) followed by a filled rectangle.
const WHITE_RECT = /(?:(?:^|\s)1(?:\.0+)?\s+1(?:\.0+)?\s+1(?:\.0+)?\s+(?:rg|sc|scn)|(?:^|\s)1(?:\.0+)?\s+g|(?:^|\s)0(?:\.0+)?\s+0(?:\.0+)?\s+0(?:\.0+)?\s+0(?:\.0+)?\s+k)\s+(?:[^\n]{0,200}?\s)?(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+re\s+(?:[\s\S]{0,20}?)\bf\*?(?=\s)/g;

// A white rectangle drawn AFTER text and FOLLOWED by more text in the same
// stream is the classic cover-up: hide a value, type a new one on top.
// Full-page or tiny rectangles (backgrounds, rules) are ignored.
function coverBoxes(stream: string, pageW: number, pageH: number, textInEarlierLayer = false): string[] {
  const hits: string[] = []; // "x y w h" as written, to find the box on the page
  for (const m of Array.from(stream.matchAll(WHITE_RECT))) {
    const w = Math.abs(Number(m[3]));
    const h = Math.abs(Number(m[4]));
    if (!isFinite(w) || !isFinite(h) || w < 4 || h < 4) continue;
    if (w * h > pageW * pageH * 0.6) continue; // background
    const at = m.index as number;
    const before = stream.slice(0, at);
    const after = stream.slice(at + m[0].length);
    if ((textInEarlierLayer || TEXT_OP.test(before)) && TEXT_OP.test(after)) hits.push(`${m[1]} ${m[2]} ${m[3]} ${m[4]}`);
  }
  return hits;
}

// ---------- concealment: what a cover hides, and what's typed on top ----------

const boxArea = (b: Box) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);

// Share of `a`'s area that lies inside `b`.
function share(a: Box, b: Box): number {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  const area = boxArea(a);
  return w > 0 && h > 0 && area > 0 ? (w * h) / area : 0;
}

// A light, opaque, filled rectangle smaller than a quarter of the page: the
// shape a white-out box takes.
function isCoverRect(r: LaidRect, page: PageScan): boolean {
  const w = r.box[2] - r.box[0], h = r.box[3] - r.box[1];
  return r.filled && r.opaque && r.lum != null && r.lum >= 0.85 && w >= 3 && h >= 3 && w * h <= page.width * page.height * 0.25;
}

// The words of a run that sit inside `box`. Glyph widths are estimated, so
// a word counts when its middle is inside: that picks out “$3,500.00” from
// “Total: $3,500.00” even when narrow and wide letters throw positions off.
function textInside(run: LaidRun, box: Box): string {
  const t = run.text;
  if (!t) return '';
  const x0 = run.box[0], w = run.box[2] - run.box[0];
  if (w <= 0 || (box[0] <= run.box[0] && box[2] >= run.box[2])) return t;
  const xAt = (i: number) => x0 + (i / t.length) * w;
  const words = Array.from(t.matchAll(/\S+/g)).filter((m) => {
    const mid = xAt((m.index as number) + m[0].length / 2);
    return mid >= box[0] && mid <= box[2];
  });
  if (words.length) return t.slice(words[0].index as number, (words[words.length - 1].index as number) + words[words.length - 1][0].length);
  const a = Math.max(0, Math.floor(((Math.max(box[0], x0) - x0) / w) * t.length + 0.25));
  const b = Math.min(t.length, Math.ceil(((Math.min(box[2], run.box[2]) - x0) / w) * t.length - 0.25));
  return t.slice(a, Math.max(a, b));
}

// Pieces of text in reading order.
function readRuns(parts: { box: Box; text: string }[]): string {
  return mergeBoxes(parts.filter((p) => p.text), 40).map((m) => m.text.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ').slice(0, 120);
}

const looksMoney = (s: string) => /\$\s?\d|\d[\d,]*\.\d{2}\b|\bUSD\b/i.test(s);
const normText = (s: string) => s.replace(/\s+/g, '').toLowerCase();

type TextCover = { page: number; box: Box; hidden: string; shown: string };

// A white box drawn over text that's still in the file, maybe with new text
// on top. Drawing order decides it: the text first, the box over it, then
// the new text. Generators draw a cell's background before its text, so
// ordinary tables don't trigger it, however the file is saved.
function textCovers(page: PageScan, pageNo: number): TextCover[] {
  const L = layoutOf(page);
  const out: TextCover[] = [];
  for (const r of L.rects) {
    if (out.length >= 12 || !isCoverRect(r, page)) continue;
    const under = L.runs.filter((x) => x.seq < r.seq && !x.invisible && !x.white && overlapRatio(x.box, r.box) >= 0.6
      && Math.min(x.box[3], r.box[3]) - Math.max(x.box[1], r.box[1]) >= 0.6 * (x.box[3] - x.box[1]));
    if (!under.length) continue;
    let hidden = readRuns(under.map((x) => ({ box: x.box, text: textInside(x, r.box) })));
    if (!hidden) {
      if (!under.some((x) => !x.text && x.raw.replace(/[()<>\s]/g, ''))) continue;
      hidden = '(text we can’t read)';
    }
    const shown = readRuns(L.runs.filter((x) => x.seq > r.seq && !x.invisible && !x.white && share(x.box, r.box) >= 0.5).map((x) => ({ box: x.box, text: x.text })));
    if (shown && normText(shown) === normText(hidden)) continue; // the same text drawn again
    out.push({ page: pageNo, box: r.box, hidden, shown });
  }
  return out;
}

type ScanHit = {
  page: number;
  box: Box;
  kind: 'box' | 'patch' | 'typed';
  state: 'ink' | 'blank' | 'unknown'; // writing underneath · blank paper · couldn't read the scan
  why?: string;                        // why the scan couldn't be read
  ink?: Ink;
  shown: string;                       // text drawn on top
  hidden: string;                      // the scan's own (OCR) text layer underneath, if any
  image?: string | null;
};
type PixelCache = { map: Map<PDFRawStream, GrayResult>; decoded: number };

function invertMat(m: Mat): Mat | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det || !isFinite(det)) return null;
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
}

// A page box in the image's pixels. The image fills the unit square of its
// own space, first row at the top.
function pixelBox(img: LaidImage, box: Box, g: Gray): [number, number, number, number] | null {
  const inv = invertMat(img.ctm);
  if (!inv) return null;
  const pts = [[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]]].map(([x, y]) => {
    const u = inv[0] * x + inv[2] * y + inv[4], v = inv[1] * x + inv[3] * y + inv[5];
    return [u * g.w, (1 - v) * g.h];
  });
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

// A scanned page is one big picture; anything drawn after it is an
// addition. For each white box or opaque patch on it, read the scan's pixels
// underneath: blank paper is harmless (a date typed into an empty field),
// writing underneath means something was hidden. Text typed straight onto
// the scan is checked the same way.
function scanOverlays(doc: PDFDocument, page: PageScan, pageNo: number, cache: PixelCache, wantImages: boolean): { hits: ScanHit[]; scanned: boolean } {
  const L = layoutOf(page);
  const area = page.width * page.height;
  const bgs = L.images.filter((im) => im.name && page.images.has(im.name) && boxArea(im.box) >= area * 0.5);
  if (!bgs.length) return { hits: [], scanned: false };
  const visible = L.runs.filter((r) => !r.invisible && !r.white && (r.text || r.raw.replace(/[()<>\s]/g, '')));
  const scanned = bgs.some((b) => boxArea(b.box) >= area * 0.8) && visible.length <= 40;
  const bgUnder = (box: Box, seq: number): LaidImage | null => {
    let best: LaidImage | null = null;
    for (const b of bgs) if (b.seq < seq && share(box, b.box) >= 0.9) best = b;
    return best;
  };
  const pixels = (img: LaidImage): GrayResult => {
    const stream = page.images.get(img.name)!;
    const hit = cache.map.get(stream);
    if (hit) return hit;
    if (cache.decoded >= 12) return { unsupported: 'too many scanned pages to check' };
    cache.decoded += 1;
    let r: GrayResult;
    try { r = imageGray(doc.context, stream); } catch { r = { unsupported: 'image' }; }
    cache.map.set(stream, r);
    return r;
  };
  const measure = (img: LaidImage, box: Box, minRatio: number, minDark: number) => {
    const g = pixels(img);
    if ('unsupported' in g) return { state: 'unknown' as const, why: g.unsupported };
    const pb = pixelBox(img, box, g);
    if (!pb) return { state: 'unknown' as const, why: 'position' };
    const px: [number, number, number, number] = [pb[0] + 1, pb[1] + 1, pb[2] - 1, pb[3] - 1];
    const ink = inkIn(g, px);
    if (!ink) return { state: 'unknown' as const, why: 'too small to measure' };
    return { state: ink.ratio >= minRatio && ink.dark >= minDark ? 'ink' as const : 'blank' as const, ink, g, px };
  };
  const hits: ScanHit[] = [];
  const covers = [
    ...L.rects.filter((r) => isCoverRect(r, page)).map((r) => ({ box: r.box, seq: r.seq, kind: 'box' as const })),
    ...L.images.filter((im) => !bgs.includes(im) && im.name && im.opaque && page.images.has(im.name) && !page.maskedImages.has(im.name)
      && boxArea(im.box) <= area * 0.25 && im.box[2] - im.box[0] >= 3 && im.box[3] - im.box[1] >= 3)
      .map((im) => ({ box: im.box, seq: im.seq, kind: 'patch' as const })),
  ].slice(0, 30);
  for (const c of covers) {
    const bg = bgUnder(c.box, c.seq);
    if (!bg) continue;
    const shown = readRuns(L.runs.filter((x) => x.seq > c.seq && !x.invisible && !x.white && share(x.box, c.box) >= 0.5).map((x) => ({ box: x.box, text: x.text })));
    // The scan's invisible OCR layer: what the scan said there, whatever the drawing order.
    const hidden = readRuns(L.runs.filter((x) => x.invisible && overlapRatio(x.box, c.box) >= 0.5).map((x) => ({ box: x.box, text: textInside(x, c.box) })));
    const m = measure(bg, c.box, 0.03, 20);
    hits.push({
      page: pageNo, box: c.box, kind: c.kind, state: m.state, why: 'why' in m ? m.why : undefined, ink: 'ink' in m ? m.ink : undefined, shown, hidden,
      image: wantImages && m.state === 'ink' && 'g' in m && m.g ? grayCropPng(m.g, m.px) : undefined,
    });
  }
  // Text typed straight onto the scan. Only on a mostly-scanned page: a
  // picture with lots of text drawn over it is a generated form.
  const typed = visible.filter((x) => bgUnder(x.box, x.seq) && !covers.some((c) => c.seq < x.seq && share(x.box, c.box) >= 0.5));
  const lines = mergeBoxes(typed.map((x) => ({ box: x.box, text: x.text })), 40).filter((t) => t.text.replace(/\s/g, '').length >= 2);
  if (lines.length <= 8) {
    for (const t of lines) {
      const bg = bgUnder(t.box, Infinity);
      if (!bg) continue;
      const m = measure(bg, t.box, 0.08, 40);
      if (m.state === 'unknown') continue; // nothing hidden by it, as far as we can tell
      const hidden = readRuns(L.runs.filter((x) => x.invisible && overlapRatio(x.box, t.box) >= 0.5).map((x) => ({ box: x.box, text: textInside(x, t.box) })));
      hits.push({
        page: pageNo, box: t.box, kind: 'typed', state: m.state, ink: m.ink, shown: t.text.replace(/\s+/g, ' ').trim(), hidden,
        image: wantImages && m.state === 'ink' && m.g ? grayCropPng(m.g, m.px) : undefined,
      });
    }
  }
  return { hits, scanned };
}

// ---------- leftovers: an earlier copy of a page still inside the file ----------

// Drawing streams that nothing in the document uses any more. A program
// that rewrites a page (rather than saving a new version on top) sometimes
// leaves the page's old drawing behind like this.
function unusedContentStreams(doc: PDFDocument): { num: number; text: string }[] {
  const ctx = doc.context;
  const seen = new Set<string>();
  const t = (ctx as any).trailerInfo || {};
  const stack: unknown[] = [t.Root, t.Info, t.Encrypt].filter(Boolean);
  let steps = 0;
  while (stack.length) {
    if (++steps > 400_000) return []; // too big to walk: skip the check
    const v = stack.pop();
    if (v instanceof PDFRef) {
      if (seen.has(v.tag)) continue;
      seen.add(v.tag);
      const o = ctx.lookup(v);
      if (o) stack.push(o);
    } else if (v instanceof PDFDict) {
      for (const [, x] of v.entries()) stack.push(x);
    } else if (v instanceof PDFArray) {
      for (const x of v.asArray()) stack.push(x);
    } else if (v instanceof PDFStream) {
      stack.push(v.dict);
    }
  }
  const out: { num: number; text: string }[] = [];
  let bytes = 0;
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (seen.has(ref.tag) || !(obj instanceof PDFStream)) continue;
    const d = obj.dict;
    // Images, fonts, forms, metadata, object and cross-reference streams all have a Type or Subtype.
    if (d.get(PDFName.of('Subtype')) || d.get(PDFName.of('Type')) || d.get(PDFName.of('Length1'))) continue;
    const raw = decodeStream(obj);
    if (!raw || raw.length > 2_000_000 || (bytes += raw.length) > 8_000_000) continue;
    const text = latin1(raw);
    if (!/(?:^|\s)(?:BT|Do|re|cm|q|Q)(?=\s|$)/.test(text)) continue;
    out.push({ num: ref.objectNumber, text });
    if (out.length >= 200) break;
  }
  return out.sort((a, b) => a.num - b.num);
}

type EarlierCopy = {
  page: number;
  old: PageScan;
  changes: TextChange[];
  addedCovers: Box[];
};

const SHOW_OPS = new Set(['Tj', 'TJ', "'", '"']);
const opOf = (statement: string) => statement.slice(statement.lastIndexOf(' ') + 1);

function earlierCopies(doc: PDFDocument, pages: PageScan[]): EarlierCopy[] {
  const orphans = unusedContentStreams(doc);
  if (!orphans.length) return [];
  const count = (list: string[]) => {
    const m = new Map<string, number>();
    for (const x of list) m.set(x, (m.get(x) || 0) + 1);
    return m;
  };
  const statements = (t: string) => drawStatements(stripStructure(t));
  const pageCounts = pages.map((p) => count(statements(p.streams.join('\n'))));
  const groups = new Map<number, { num: number; text: string }[]>();
  for (const o of orphans) {
    const own = count(statements(o.text));
    const total = Array.from(own.values()).reduce((s, n) => s + n, 0);
    if (!total) continue;
    let best = -1, bestFrac = 0;
    pageCounts.forEach((m, i) => {
      let hit = 0;
      for (const [k, n] of Array.from(own.entries())) hit += Math.min(n, m.get(k) || 0);
      if (hit / total > bestFrac) { bestFrac = hit / total; best = i; }
    });
    if (best >= 0 && bestFrac >= 0.8) groups.set(best, [...(groups.get(best) || []), o]);
  }
  const out: EarlierCopy[] = [];
  for (const [i, group] of Array.from(groups.entries())) {
    const page = pages[i];
    const oldCounts = count(group.flatMap((g) => statements(g.text)));
    const oldTotal = Array.from(oldCounts.values()).reduce((s, n) => s + n, 0);
    const pageTotal = Array.from(pageCounts[i].values()).reduce((s, n) => s + n, 0);
    let shared = 0;
    for (const [k, n] of Array.from(oldCounts.entries())) shared += Math.min(n, pageCounts[i].get(k) || 0);
    // The leftovers must be a real earlier copy of this page, not a stray piece.
    if (oldTotal < 3 || shared < pageTotal * 0.4) continue;
    const extra = Array.from(pageCounts[i].entries()).some(([k, n]) => n > (oldCounts.get(k) || 0) && (PAINT_OPS.has(opOf(k)) || SHOW_OPS.has(opOf(k))));
    const missing = Array.from(oldCounts.entries()).some(([k, n]) => n > (pageCounts[i].get(k) || 0) && (PAINT_OPS.has(opOf(k)) || SHOW_OPS.has(opOf(k))));
    if (!extra && !missing) continue;
    const old: PageScan = { ...page, streams: group.map((g) => g.text), hash: sha(group.map((g) => g.text).join('\n')) };
    let changes: TextChange[] = [];
    try { changes = lineDiff(old, page); } catch { changes = []; }
    const key = (x: LaidRect) => `${x.box.map((v) => Math.round(v)).join(',')}|${x.filled}|${x.white}`;
    const had = count(layoutOf(old).rects.map(key));
    const addedCovers: Box[] = [];
    for (const r of layoutOf(page).rects) {
      const n = had.get(key(r)) || 0;
      if (n > 0) { had.set(key(r), n - 1); continue; }
      if (isCoverRect(r, page)) addedCovers.push(r.box);
    }
    if (!changes.length && !addedCovers.length) continue;
    out.push({ page: i + 1, old, changes, addedCovers });
  }
  return out;
}

// ---------- Content Credentials (C2PA) ----------

type FoundCredentials = { info: C2paInfo; where: 'file' | 'image'; pages: number[]; fullPage: boolean };

// The label on the file itself, or on a JPEG inside it (an AI-made picture
// pasted in, or a whole "scan" that an AI image tool produced).
function findCredentials(doc: PDFDocument, pages: PageScan[]): FoundCredentials | null {
  let best: FoundCredentials | null = null;
  const better = (f: FoundCredentials) => !best || (f.info.ai && !best.info.ai);
  let checked = 0;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream) || ++checked > 5000) continue;
    const d = obj.dict;
    const sub = (nameOf(d.get(PDFName.of('Subtype'))) || '').replace(/#2f/i, '/');
    if (sub === 'application/c2pa' || nameOf(d.get(PDFName.of('Type'))) === 'EmbeddedFile') {
      const bytes = decodeStream(obj);
      if (!bytes || bytes.length < 16 || latin1(bytes.subarray(4, 8)) !== 'jumb') continue;
      const info = readC2pa(bytes);
      const f: FoundCredentials = { info: info as C2paInfo, where: 'file', pages: [], fullPage: false };
      if (info && better(f)) best = f;
    } else if (sub === 'Image') {
      const fv = d.lookup(PDFName.of('Filter'));
      const filters = fv instanceof PDFArray ? fv.asArray().map(nameOf) : [nameOf(fv)];
      if (filters.length !== 1 || filters[0] !== 'DCTDecode') continue;
      const info = jpegC2pa(obj.contents);
      if (!info) continue;
      const used: number[] = [];
      let fullPage = false;
      pages.forEach((p, i) => {
        const names = Array.from(p.images.entries()).filter(([, s]) => s === obj).map(([n]) => n);
        if (!names.length) return;
        used.push(i + 1);
        if (layoutOf(p).images.some((im) => names.includes(im.name) && boxArea(im.box) >= p.width * p.height * 0.5)) fullPage = true;
      });
      const f: FoundCredentials = { info, where: 'image', pages: used, fullPage };
      if (better(f)) best = f;
    }
  }
  return best;
}

function scriptTool(s: string | null | undefined): string | null {
  if (!s) return null;
  const low = s.toLowerCase();
  if (low.includes('ocrmypdf')) return null; // scan OCR tool built on pikepdf: normal for scans
  return SCRIPT_TOOLS.find((t) => low.includes(t)) || null;
}

// ---------- document fingerprint (per saved version) ----------

type DocPrint = {
  pages: PageScan[];
  producer: string | null;
  modified: string | null;
  formValues: Map<string, FieldValue>;
};

type FieldValue = { raw: string; text: string; page: number | null };

async function loadDoc(bytes: Uint8Array): Promise<PDFDocument | null> {
  try {
    return await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
  } catch {
    return null;
  }
}

function formValues(doc: PDFDocument): Map<string, FieldValue> {
  const out = new Map<string, FieldValue>();
  try {
    const pageIndex = new Map<string, number>();
    doc.getPages().forEach((p, i) => pageIndex.set(String(p.ref), i + 1));
    for (const f of doc.getForm().getFields()) {
      const acro = (f as any).acroField;
      const v = acro?.dict?.get(PDFName.of('V'));
      let text = '';
      try { text = v && typeof (v as any).decodeText === 'function' ? (v as any).decodeText() : v ? String(v).replace(/^\//, '') : ''; } catch { text = v ? String(v) : ''; }
      let page: number | null = null;
      try {
        const w = acro?.getWidgets?.()[0];
        const pref = w?.P?.();
        if (pref) page = pageIndex.get(String(pref)) ?? null;
      } catch { /* no page */ }
      out.set(f.getName(), { raw: v ? String(v) : '', text: text.replace(/\s+/g, ' ').trim().slice(0, 80), page });
    }
  } catch { /* no form */ }
  return out;
}

// Same text, drawn the same way, but made invisible, turned white or moved:
// the content stream changed while the text and drawing signatures didn't,
// which otherwise reads as "accessibility tags only".
function hiddenOrMoved(a: PageScan, b: PageScan): { before: string; after: string } | null {
  let la: LaidRun[], lb: LaidRun[];
  try { la = layoutOf(a).runs; lb = layoutOf(b).runs; } catch { return null; }
  if (la.length !== lb.length) return null;
  for (let k = 0; k < la.length; k++) {
    const x = la[k], y = lb[k];
    if (x.raw !== y.raw) return null; // not the same sequence; leave it to the other checks
    const label = (x.text || y.text || 'text').replace(/\s+/g, ' ').trim().slice(0, 60) || 'text';
    if (!x.invisible && y.invisible) return { before: label, after: `${label} (made invisible)` };
    if (!x.white && y.white) return { before: label, after: `${label} (turned white)` };
    if (Math.abs(x.box[0] - y.box[0]) > 3 || Math.abs(x.box[1] - y.box[1]) > 3) return { before: label, after: `${label} (moved)` };
  }
  return null;
}

function printDoc(doc: PDFDocument): DocPrint {
  const pages = doc.getPages().slice(0, MAX_PAGES_HASHED).map((p) => scanPage(doc, p));
  return {
    pages,
    producer: getText(() => doc.getProducer()),
    modified: safeDate(() => doc.getModificationDate()),
    formValues: formValues(doc),
  };
}

function diffPrints(prev: DocPrint, next: DocPrint, signedHere: boolean, index: number): RevisionInfo {
  const pagesChanged: number[] = [];
  const pagesGraphicsOnly: number[] = [];
  const pagesTagsOnly: number[] = [];
  const textChanges: RevisionInfo['textChanges'] = [];
  const shared = Math.min(prev.pages.length, next.pages.length);
  for (let i = 0; i < shared; i++) {
    const a = prev.pages[i], b = next.pages[i];
    const formChanged = a.xobjSig !== b.xobjSig;
    if (a.hash === b.hash && !formChanged) continue;
    const lines = a.hash !== b.hash && a.textSig !== b.textSig && a.textBag !== b.textBag ? lineDiffCached(a, b) : [];
    const formText = formChanged && a.xobjTextSig !== b.xobjTextSig ? textDelta(a.xobjText, b.xobjText) : null;
    if (lines.length || formText) {
      pagesChanged.push(i + 1);
      // Changed lines first (that's the edit), then added, then removed.
      const order = { changed: 0, added: 1, removed: 2 } as const;
      for (const c of lines.slice().sort((x, y) => order[x.kind] - order[y.kind]).slice(0, 6)) {
        textChanges.push({ page: i + 1, before: c.before.slice(0, 80), after: c.after.slice(0, 80) });
      }
      if (formText) textChanges.push({ page: i + 1, before: formText.before, after: formText.after });
    } else {
      const hidden = a.hash !== b.hash && a.textSig === b.textSig ? hiddenOrMoved(a, b) : null;
      if (hidden) {
        pagesChanged.push(i + 1);
        textChanges.push({ page: i + 1, ...hidden });
      } else if (a.drawSig !== b.drawSig || formChanged) {
        pagesGraphicsOnly.push(i + 1);
      } else {
        pagesTagsOnly.push(i + 1);
      }
    }
  }
  const pagesAdded = Math.max(0, next.pages.length - prev.pages.length);
  const pagesRemoved = Math.max(0, prev.pages.length - next.pages.length);
  const count = (pages: PageScan[]) => {
    const m = new Map<string, number>();
    for (const p of pages) for (const a of p.annots) m.set(a, (m.get(a) || 0) + 1);
    return m;
  };
  const before = count(prev.pages);
  const annotationsAdded: string[] = [];
  for (const [sub, n] of Array.from(count(next.pages).entries())) {
    for (let k = before.get(sub) || 0; k < n; k++) annotationsAdded.push(sub);
  }
  // First-time filling is normal; changing a value that was already filled
  // in (a limit, a date, a policy number) is reported with before/after.
  let formFieldsChanged = 0;
  const fieldEdits: NonNullable<RevisionInfo['fieldEdits']> = [];
  for (const [name, v] of Array.from(next.formValues.entries())) {
    const was = prev.formValues.get(name);
    if ((was?.raw ?? '') === v.raw) continue;
    formFieldsChanged += 1;
    if (was && was.text) fieldEdits.push({ field: name, page: v.page ?? was.page, before: was.text, after: v.text });
  }
  // Shown in the version timeline like other before/after changes.
  if (!pagesChanged.length) {
    for (const e of fieldEdits.slice(0, 6)) textChanges.push({ page: e.page ?? 1, before: `${e.field}: ${e.before}`, after: `${e.field}: ${e.after || '(blank)'}` });
  }
  const markup = annotationsAdded.filter((a) => a !== 'Widget' && a !== 'Link');
  let kind: RevisionInfo['kind'];
  let summary: string;
  const by = next.producer ? ` with ${next.producer}` : '';
  if (pagesChanged.length) {
    kind = 'content';
    const shown = textChanges.find((t) => t.before || t.after);
    summary = shown
      ? `Changed the text on ${pageList(pagesChanged)}${by}: “${shown.before || '(nothing)'}” became “${shown.after || '(removed)'}”.`
      : `Changed the text on ${pageList(pagesChanged)}${by}.`;
  } else if (pagesRemoved) {
    kind = 'content';
    summary = `Removed ${pagesRemoved} page${pagesRemoved === 1 ? '' : 's'}${by}.`;
  } else if (pagesGraphicsOnly.length) {
    kind = 'graphics';
    summary = `Changed the drawing on ${pageList(pagesGraphicsOnly)}${by}; the text is the same.`;
  } else if (markup.length) {
    kind = 'markup';
    summary = `Added ${markup.includes('FreeText') ? 'a typed text box on top of the page' : `markup (${Array.from(new Set(markup)).join(', ')})`}${by}.`;
  } else if (signedHere) {
    kind = 'signature';
    summary = 'Added a digital signature. Normal for signed documents.';
  } else if (formFieldsChanged || annotationsAdded.includes('Widget')) {
    kind = 'form';
    const e = fieldEdits[0];
    summary = e
      ? `Changed ${fieldEdits.length === 1 ? 'a filled-in form value' : `${fieldEdits.length} filled-in form values`}${by}: “${e.before}” became “${e.after || '(blank)'}”.`
      : `Filled in ${formFieldsChanged || 'some'} form field${formFieldsChanged === 1 ? '' : 's'}. Normal for fillable documents.`;
  } else if (pagesAdded) {
    kind = 'content';
    summary = `Added ${pagesAdded} page${pagesAdded === 1 ? '' : 's'}${by}.`;
  } else if (pagesTagsOnly.length) {
    kind = 'structure';
    summary = `Added accessibility tags or structure to ${pageList(pagesTagsOnly)}; the visible text and drawing didn’t change.`;
  } else {
    kind = 'metadata';
    summary = 'Re-saved without changing the pages (metadata only).';
  }
  return { index, producer: next.producer, modified: next.modified, pagesChanged, pagesAdded, pagesRemoved, fieldEdits, annotationsAdded, formFieldsChanged, signed: signedHere, textChanges, pagesGraphicsOnly, pagesTagsOnly, kind, summary };
}

// ---------- main ----------

// `evidenceImages`: include a picture of what's under each cover-up on a
// scanned page (a PNG data URL per spot). Meant for showing to the user right
// away; callers that store the result should drop the images first (see
// withoutEvidenceImages), since we don't keep pieces of people's files.
export async function analyzePdfForensics(buffer: Buffer, opts: { evidenceImages?: boolean } = {}): Promise<PdfForensics> {
  const doc = await PDFDocument.load(buffer, { updateMetadata: false, ignoreEncryption: true, throwOnInvalidObject: false });
  const raw = scanRaw(buffer);
  const flags: ForensicFlag[] = [];
  const normal: NormalNote[] = [];
  const flag = (f: ForensicFlag) => flags.push(f);
  const ok = (code: string, title: string, desc: string) => normal.push({ code, title, desc });
  const regions: ForensicRegion[] = [];
  const region = (page: PageScan, pageNo: number, box: Box, kind: ForensicRegion['kind'], sev: ForensicRegion['sev'], label: string, detail?: string) => {
    if (regions.length >= 80 || !sane(box, page)) return;
    const pad = kind === 'text_changed' || kind === 'text_removed' || kind === 'touchup' || kind === 'invisible_text' ? 1.5 : 0;
    regions.push({
      page: pageNo,
      rect: [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad].map((v) => Math.round(v * 10) / 10) as Box,
      kind, sev, label,
      ...(detail ? { detail: detail.replace(/\s+/g, ' ').trim().slice(0, 120) } : {}),
    });
  };

  const creationDate = safeDate(() => doc.getCreationDate());
  const modificationDate = safeDate(() => doc.getModificationDate());
  const producer = getText(() => doc.getProducer());
  const creator = getText(() => doc.getCreator());
  const author = getText(() => doc.getAuthor());
  const title = getText(() => doc.getTitle());
  const subject = getText(() => doc.getSubject());
  const keywords = getText(() => doc.getKeywords());
  const pdfVersion = buffer.subarray(0, 16).toString('latin1').match(/%PDF-(\d\.\d)/)?.[1] || null;

  // XMP: raw packets (one per saved version when uncompressed) + the
  // catalog's current metadata stream (may be compressed).
  const packets = [...raw.xmpPackets];
  try {
    const md = doc.catalog.lookup(PDFName.of('Metadata'));
    const bytes = decodeStream(md);
    if (bytes) {
      const x = latin1(bytes);
      if (x.includes('xmpmeta') && !packets.includes(x)) packets.push(x);
    }
  } catch { /* none */ }
  const xmps = packets.map(parseXmp);
  const xmp = xmps[xmps.length - 1];

  const encryptedContent = raw.encrypted;
  const finalPrint = printDoc(doc);
  const pages = finalPrint.pages;
  let creds: FoundCredentials | null = null;
  try { creds = findCredentials(doc, pages); } catch { creds = null; }
  const credsName = creds ? (creds.info.aiAgent || creds.info.agents[0] || null) : null;

  // ---- 1. Saved versions (incremental updates) ----
  // A linearized ("fast web view") file legitimately has two %%EOF markers.
  const eofs = raw.eofEnds;
  const baseEofs = raw.linearized && eofs.length >= 2 ? 2 : 1;
  const laterSaves = Math.max(0, eofs.length - baseEofs);
  const revisions: RevisionInfo[] = [];
  // Byte offset where each entry of `revisions` ends (same index).
  let revisionEnds: number[] = [];
  if (laterSaves > 0 && !encryptedContent) {
    // Rebuild each version from the bytes up to its %%EOF and compare.
    // Always keep the real original plus the latest saves: keeping only the
    // last 8 labelled a later save "Original" and hid any edit made before
    // it behind a run of trivial re-saves.
    const allEnds = eofs.slice(baseEofs - 1);
    const ends = allEnds.length > MAX_REVISIONS ? [allEnds[0], ...allEnds.slice(-(MAX_REVISIONS - 1))] : allEnds;
    revisionEnds = ends;
    const prints: (DocPrint | null)[] = [];
    for (let i = 0; i < ends.length; i++) {
      if (i === ends.length - 1) { prints.push(finalPrint); continue; }
      const d = await loadDoc(buffer.subarray(0, ends[i]));
      let pr: DocPrint | null = null;
      try { pr = d ? printDoc(d) : null; } catch { pr = null; } // e.g. no catalog yet
      prints.push(pr);
    }
    const sigEndsByRev = (end: number, prevEnd: number) => raw.signatures.some((sg) => sg.coveredEnd > prevEnd && sg.coveredEnd <= end + 2);
    prints.forEach((p, i) => {
      if (i === 0) {
        revisions.push({ index: 1, producer: p?.producer ?? null, modified: p?.modified ?? null, pagesChanged: [], pagesAdded: 0, annotationsAdded: [], formFieldsChanged: 0, signed: false, textChanges: [], pagesGraphicsOnly: [], pagesTagsOnly: [], kind: 'original', summary: `Original document${p?.producer ? `, made with ${p.producer}` : ''}.` });
        return;
      }
      const prev = prints[i - 1];
      if (!p || !prev) {
        revisions.push({ index: i + 1, producer: p?.producer ?? null, modified: p?.modified ?? null, pagesChanged: [], pagesAdded: 0, annotationsAdded: [], formFieldsChanged: 0, signed: false, textChanges: [], pagesGraphicsOnly: [], pagesTagsOnly: [], kind: 'unknown', summary: 'Saved again; this version couldn’t be rebuilt to compare.' });
        return;
      }
      const r = diffPrints(prev, p, sigEndsByRev(ends[i], ends[i - 1]), i + 1);
      // A save whose only addition is a Content Credentials label isn't
      // "metadata only": it's the file stating who (or what) made it.
      if (creds?.where === 'file' && (r.kind === 'metadata' || r.kind === 'structure') && raw.c2paAt.some((at) => at > ends[i - 1] && at <= ends[i])) {
        r.kind = 'credentials';
        r.summary = creds.info.ai
          ? `Added a Content Credentials label (C2PA) saying the content was made by ${credsName || 'an AI model'}${creds.info.sourceTypes.includes('trainedAlgorithmicMedia') ? ', a generative AI model' : ''}.`
          : `Added a Content Credentials label (C2PA)${credsName ? ` naming ${credsName}` : ''}.`;
      }
      revisions.push(r);
    });

    // Where each change is on the page.
    revisions.forEach((r, i) => {
      const prev = prints[i - 1], next = prints[i];
      if (!prev || !next || i === 0) return;
      for (const pg of r.pagesChanged) {
        const a = prev.pages[pg - 1], b = next.pages[pg - 1];
        if (!a || !b) continue;
        const changes = lineDiffCached(a, b);
        // A page whose text was re-encoded throughout has nothing specific to point at.
        if (changes.length > 25 && changes.length > 0.6 * linesOf(b).length) continue;
        for (const c of changes) {
          if (c.kind === 'changed' && c.boxNew) {
            region(b, pg, c.boxNew, 'text_changed', 'critical', `Text changed in version ${r.index}`,
              c.before || c.after ? `“${readableOnly(c.before) || '(nothing)'}” → “${readableOnly(c.after) || '(removed)'}”` : undefined);
          } else if (c.kind === 'added' && c.boxNew) {
            region(b, pg, c.boxNew, 'text_changed', 'critical', `Text added in version ${r.index}`, readableOnly(c.after) ? `Reads “${c.after}”` : undefined);
          } else if (c.kind === 'removed' && c.boxOld) {
            region(a, pg, c.boxOld, 'text_removed', 'warning', `Text removed in version ${r.index}`, readableOnly(c.before) ? `Used to read “${c.before}”` : undefined);
          }
        }
      }
      for (const pg of [...r.pagesChanged, ...r.pagesGraphicsOnly]) {
        const a = prev.pages[pg - 1], b = next.pages[pg - 1];
        if (!a || !b) continue;
        const area = b.width * b.height;
        const left = new Map<string, number>();
        // By position, not by how the command is written: editors re-write the
        // whole page (new matrices, renamed images) when saving one edit.
        const key = (x: LaidRect) => `${x.box.map((v) => Math.round(v)).join(',')}|${x.filled}|${x.white}`;
        for (const x of layoutOf(a).rects) left.set(key(x), (left.get(key(x)) || 0) + 1);
        let shown = 0;
        for (const x of layoutOf(b).rects) {
          const n = left.get(key(x)) || 0;
          if (n > 0) { left.set(key(x), n - 1); continue; }
          const w = x.box[2] - x.box[0], h = x.box[3] - x.box[1];
          if (w < 3 || h < 3 || w * h > area * 0.6 || shown >= 6) continue; // rules and backgrounds
          shown += 1;
          region(b, pg, x.box, 'drawing_added', x.white ? 'critical' : 'warning', x.white ? `White box added in version ${r.index}` : `Shape added in version ${r.index}`,
            x.white ? 'Covers whatever was underneath it' : undefined);
        }
        const imgs = new Map<string, number>();
        const ikey = (x: { box: Box }) => x.box.map((v) => Math.round(v)).join(',');
        for (const x of layoutOf(a).images) imgs.set(ikey(x), (imgs.get(ikey(x)) || 0) + 1);
        for (const x of layoutOf(b).images) {
          const n = imgs.get(ikey(x)) || 0;
          if (n > 0) { imgs.set(ikey(x), n - 1); continue; }
          const w = x.box[2] - x.box[0], h = x.box[3] - x.box[1];
          if (w * h > area * 0.9) continue; // full-page scan
          region(b, pg, x.box, 'drawing_added', 'warning', `Image added in version ${r.index}`, 'Stamps and logos look like this; so does a pasted-in value');
        }
      }
      if (r.kind === 'markup') {
        for (let pg = 1; pg <= next.pages.length; pg++) {
          const a = prev.pages[pg - 1], b = next.pages[pg - 1];
          if (!b) continue;
          const had = new Set((a?.annotRects || []).map((x) => `${x.sub}|${x.rect?.join(',')}`));
          for (const x of b.annotRects) {
            if (!x.rect || x.sub === 'Widget' || x.sub === 'Link' || x.sub === 'FreeText' || had.has(`${x.sub}|${x.rect.join(',')}`)) continue;
            region(b, pg, x.rect, 'markup', 'warning', `${x.sub} added in version ${r.index}`, x.contents || undefined);
          }
        }
      }
    });

    const content = revisions.filter((r) => r.kind === 'content');
    const graphics = revisions.filter((r) => r.kind === 'graphics');
    const markup = revisions.filter((r) => r.kind === 'markup');
    const benign = revisions.filter((r) => r.kind === 'form' || r.kind === 'signature' || r.kind === 'metadata' || r.kind === 'structure');
    for (const r of content) {
      const shown = r.textChanges.find((t) => t.before || t.after);
      flag({
        sev: 'critical', code: 'VERSION_CONTENT_CHANGED',
        title: shown
          ? `Text changed after it was created: “${shown.before || '(nothing)'}” → “${shown.after || '(removed)'}”`
          : !r.pagesChanged.length && r.pagesRemoved
            ? `${r.pagesRemoved} page${r.pagesRemoved === 1 ? '' : 's'} removed after it was created`
            : `Text changed after it was created (${pageList(r.pagesChanged)})`,
        desc: `The file still contains the earlier version. Version ${r.index}${r.modified ? ` (saved ${fmtDate(r.modified)})` : ''} ${r.summary.charAt(0).toLowerCase() + r.summary.slice(1)} Compare it with what the sender confirmed.`,
        pts: 45,
      });
    }
    for (const r of graphics) {
      flag({
        sev: 'warning', code: 'VERSION_GRAPHICS_CHANGED',
        title: `Drawing changed in a later save (${pageList(r.pagesGraphicsOnly)})`,
        desc: `Version ${r.index} changed lines, shapes or images, but none of the text. Often harmless (a logo or stamp), but a box drawn over a value looks like this too.`,
        pts: 15,
      });
    }
    for (const r of markup) {
      const typed = r.annotationsAdded.includes('FreeText');
      flag({
        sev: 'warning', code: 'VERSION_MARKUP_ADDED',
        title: typed ? 'Text typed on top in a later save' : 'Markup added in a later save',
        desc: `Version ${r.index} ${r.summary.charAt(0).toLowerCase() + r.summary.slice(1)} Typed text boxes can cover the original numbers.`,
        pts: typed ? 25 : 10,
      });
    }
    // Filled-in values changed in a later save. Re-issuing a certificate
    // (new holder or date) does this too, so it's a warning, with the values.
    const valueEdits = revisions.flatMap((r) => (r.fieldEdits || []).map((e) => ({ ...e, index: r.index, modified: r.modified })));
    if (valueEdits.length) {
      const e = valueEdits[0];
      const more = valueEdits.length > 1 ? ` (+${valueEdits.length - 1} more)` : '';
      flag({
        sev: 'warning', code: 'FORM_VALUES_CHANGED',
        title: `A filled-in value was changed later: “${e.before}” → “${e.after || '(blank)'}”${more}`,
        desc: `Version ${e.index}${e.modified ? ` (saved ${fmtDate(e.modified)})` : ''} changed form field values that were already filled in (${valueEdits.slice(0, 3).map((x) => `${x.field}: “${x.before}” → “${x.after || '(blank)'}”`).join('; ')}). Re-issuing a certificate to a new holder does this too; a changed amount, date or policy number is worth confirming with the sender or insurer.`,
        pts: 25,
      });
    }
    if (!content.length && !graphics.length && !markup.length && !valueEdits.length && benign.length) {
      ok('LATER_SAVES_BENIGN', `Saved ${benign.length + 1} times — only ${Array.from(new Set(benign.map((r) => r.kind === 'form' ? 'form filling' : r.kind === 'signature' ? 'signing' : r.kind === 'structure' ? 'accessibility tags' : 'metadata updates'))).join(' and ')}`,
        'The later saves didn’t change any visible text or drawing. Filling in form fields, signing, adding accessibility tags or re-saving is normal.');
    }
  } else if (laterSaves > 0 && encryptedContent) {
    flag({ sev: 'warning', code: 'VERSIONS_ENCRYPTED', title: `Saved ${laterSaves + 1} times (encrypted, couldn’t compare)`, desc: 'The file contains later saves, but it’s encrypted so we couldn’t see what changed.', pts: 10 });
  } else {
    ok('SINGLE_SAVE', 'Saved once', raw.linearized
      ? 'No later versions inside the file. Its two internal end markers come from “fast web view” formatting, which is normal.'
      : 'No later versions inside the file — it hasn’t been re-saved since it was made.');
  }

  // ---- 2. Digital signatures ----
  if (raw.signatures.length) {
    const lastCovered = Math.max(...raw.signatures.map((s) => s.coveredEnd));
    const fileEnd = eofs.length ? eofs[eofs.length - 1] : buffer.length;
    // Only versions saved after the signed bytes count: an edit made before
    // signing (then signed, then e.g. an LTV save) is covered by the signature.
    const changedAfter = fileEnd - lastCovered > 64 && revisions.some((r, i) =>
      (r.kind === 'content' || r.kind === 'markup') && (revisionEnds[i] ?? 0) > lastCovered + 2);
    if (fileEnd - lastCovered > 64) {
      flag({
        sev: changedAfter ? 'critical' : 'warning', code: 'CHANGED_AFTER_SIGNING',
        title: changedAfter ? 'Pages changed after it was signed' : 'Saved again after it was signed',
        desc: changedAfter
          ? 'The digital signature covers an earlier version; the pages were changed afterwards. The signature doesn’t vouch for what you see now.'
          : 'Something was added after signing. It may only be another signature or form data — open it in Adobe Reader to see the signature status.',
        pts: changedAfter ? 45 : 10,
      });
    } else {
      ok('SIGNED_INTACT', 'Digitally signed, nothing changed since', 'The signature covers the whole file. That’s a good sign — but check in Adobe Reader that the signer is who you expect.');
    }
  }

  // ---- 3. Acrobat "Edit Text" marker ----
  const touchPages = pages.map((p, i) => (p.streams.some((s) => /TouchUp_TextEdit/.test(s)) ? i + 1 : 0)).filter(Boolean);
  if (touchPages.length || raw.touchUpRaw) {
    flag({
      sev: 'critical', code: 'TOUCHUP_TEXTEDIT',
      title: `Text was edited with Acrobat’s “Edit Text” tool${touchPages.length ? ` (${pageList(touchPages)})` : ''}`,
      desc: 'Acrobat leaves this marker on text someone retyped after the document was made. Look closely at amounts, dates and names.',
      pts: 45,
    });
  }

  // ---- 4. What white boxes and pasted patches hide ----
  const evidence: ForensicEvidence[] = [];
  const concealedPages = new Set<number>(); // a cover-up was measured precisely here
  const measuredPages = new Set<number>();  // every box on the scan was measured (blank or not)
  const q = (s: string) => `“${s}”`;
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const roundBox = (b: Box) => b.map((v) => Math.round(v * 10) / 10) as Box;

  // 4a. Over text that's still in the file underneath.
  const tcovers: TextCover[] = [];
  pages.forEach((p, i) => { try { tcovers.push(...textCovers(p, i + 1)); } catch { /* unreadable page */ } });
  const retyped = tcovers.filter((c) => c.shown);
  const whited = tcovers.filter((c) => !c.shown);
  // A number replaced by a number (an amount, a date, an MC) is the edit that
  // matters; other covered text can be a generator's overflow.
  const valueLike = (c: TextCover) => /\d/.test(c.hidden) && /\d/.test(c.shown);
  if (retyped.length) {
    const c = retyped.find(valueLike) || retyped[0];
    const strongText = retyped.some(valueLike);
    flag({
      sev: strongText ? 'critical' : 'warning', code: 'TEXT_COVERED_RETYPED',
      title: `Text hidden under a white box, with new text on top: ${q(c.hidden)} → ${q(c.shown)}${retyped.length > 1 ? ` (+${retyped.length - 1} more)` : ''}`,
      desc: `On ${pageList(Array.from(new Set(retyped.map((x) => x.page))))}, ${q(c.hidden)} is still in the file but covered by a white box, and ${q(c.shown)} is written over it. That changes what the page shows without leaving an earlier version behind. Confirm the real ${looksMoney(c.hidden + c.shown) ? 'amount' : 'value'} with the sender.`,
      pts: strongText ? 50 : 25,
    });
  }
  if (whited.length) {
    flag({
      sev: 'warning', code: 'TEXT_WHITED_OUT',
      title: `Text hidden under a white box: ${q(whited[0].hidden)}${whited.length > 1 ? ` (+${whited.length - 1} more)` : ''}`,
      desc: `It’s still in the file but can’t be seen on ${pageList(Array.from(new Set(whited.map((x) => x.page))))}. Sometimes that’s a leftover from the program that made the PDF; sometimes it’s a charge, a condition or a name someone removed.`,
      pts: 20,
    });
  }
  for (const c of tcovers) {
    concealedPages.add(c.page);
    const strongText = Boolean(c.shown) && valueLike(c);
    region(pages[c.page - 1], c.page, c.box, 'cover_box', strongText ? 'critical' : 'warning',
      c.shown ? 'White box over text, new text on top' : 'White box over text',
      c.shown ? `Hidden: “${c.hidden}” · Shown: “${c.shown}”` : `Hidden: “${c.hidden}”`);
    if (evidence.length < 8) {
      evidence.push({ page: c.page, rect: roundBox(c.box), kind: 'text', label: c.shown ? 'Covered with a white box and retyped' : 'Covered with a white box', hiddenText: c.hidden, ...(c.shown ? { shownText: c.shown } : {}) });
    }
  }

  // 4b. On a scanned page: the scan's own pixels under each cover.
  const pixelCache: PixelCache = { map: new Map(), decoded: 0 };
  const scanHits: ScanHit[] = [];
  const scannedPages: number[] = [];
  pages.forEach((p, i) => {
    if (!p.hasImage) return;
    try {
      const r = scanOverlays(doc, p, i + 1, pixelCache, Boolean(opts.evidenceImages));
      if (r.scanned) scannedPages.push(i + 1);
      scanHits.push(...r.hits);
      const boxes = r.hits.filter((h) => h.kind !== 'typed');
      if (boxes.length && boxes.every((h) => h.state !== 'unknown')) measuredPages.add(i + 1);
    } catch { /* unreadable page */ }
  });
  const pct = (h: ScanHit) => Math.round((h.ink?.ratio || 0) * 100);
  const coverName = (h: ScanHit) => (h.kind === 'patch' ? 'a pasted-in picture' : 'a white box');
  const pagesOf = (hs: ScanHit[]) => pageList(Array.from(new Set(hs.map((x) => x.page))));
  const more = (hs: ScanHit[]) => (hs.length > 1 ? ` (+${hs.length - 1} more)` : '');
  const hiding = scanHits.filter((h) => h.state === 'ink' && h.kind !== 'typed');
  const scanRetyped = hiding.filter((h) => h.shown);
  const scanCovered = hiding.filter((h) => !h.shown);
  const typedOver = scanHits.filter((h) => h.state === 'ink' && h.kind === 'typed');
  const unreadable = scanHits.filter((h) => h.state === 'unknown' && h.kind !== 'typed' && h.shown);
  const typedBlank = scanHits.filter((h) => h.state === 'blank' && h.shown);
  if (scanRetyped.length) {
    const h = scanRetyped.find((x) => looksMoney(x.shown)) || scanRetyped[0];
    flag({
      sev: 'critical', code: 'SCAN_COVERED_RETYPED',
      title: `${cap(coverName(h))} hides writing on the scanned page, with ${q(h.shown)} typed on top${more(scanRetyped)} (${pagesOf(scanRetyped)})`,
      desc: `${cap(pagesOf(scanRetyped))} is a scanned picture of the document. ${cap(coverName(h))} was drawn over a spot where the scan has writing (${pct(h)}% of it is ink${h.hidden ? `; the scan’s text layer still reads ${q(h.hidden)} there` : ''}), and ${q(h.shown)} was typed on top. That’s how ${looksMoney(h.shown) ? 'an amount' : 'a value'} gets changed on a scanned document. Compare what’s underneath with what the page shows, and confirm it with the sender.`,
      pts: 50,
    });
  }
  if (scanCovered.length) {
    const h = scanCovered[0];
    flag({
      sev: 'warning', code: 'SCAN_COVERED',
      title: `${cap(coverName(h))} hides writing on the scanned page${more(scanCovered)} (${pagesOf(scanCovered)})`,
      desc: `The scan has writing under it (${pct(h)}% of the spot is ink${h.hidden ? `; its text layer reads ${q(h.hidden)}` : ''}), and nothing is typed on top, so something on the page was blanked out. Compare it with what the sender confirmed.`,
      pts: 25,
    });
  }
  if (typedOver.length) {
    const h = typedOver[0];
    flag({
      sev: 'warning', code: 'SCAN_TYPED_OVER',
      title: `Text typed over writing on the scanned page: ${q(h.shown)}${more(typedOver)} (${pagesOf(typedOver)})`,
      desc: 'The typed text sits on top of writing that’s part of the scan, so the two overlap. E-signing apps type into blank spaces; typing over the scan can hide the original value. Look at that spot closely.',
      pts: 15,
    });
  }
  if (unreadable.length) {
    const h = unreadable[0];
    flag({
      sev: 'warning', code: 'SCAN_COVER_UNCHECKED',
      title: `${cap(coverName(h))} on the scanned page has ${q(h.shown)} typed on top${more(unreadable)} (${pagesOf(unreadable)})`,
      desc: `We couldn’t read the scan underneath (${h.why || 'unsupported image'}), so we can’t tell whether it hides anything. Treat it as unchecked, not as clean: look at that spot and confirm the value with the sender.`,
      pts: 20,
    });
  }
  if (typedBlank.length) {
    const examples = Array.from(new Set(typedBlank.map((h) => h.shown))).slice(0, 3).map(q).join(', ');
    ok('SCAN_TYPED_BLANK', `Text added in blank spaces on the scan (${pagesOf(typedBlank)})`,
      `${examples} ${typedBlank.length === 1 ? 'sits' : 'sit'} on empty paper in the scan, the way e-signing and fill-in apps add a date or a name. Nothing underneath is covered.`);
  }
  for (const h of scanHits) {
    if (h.state === 'blank') continue;
    const p = pages[h.page - 1];
    if (h.state === 'ink') concealedPages.add(h.page);
    if (h.kind === 'typed') {
      if (h.state === 'ink') region(p, h.page, h.box, 'overlay', 'warning', 'Typed over writing on the scan', `Reads “${h.shown}”`);
    } else if (h.state === 'ink') {
      region(p, h.page, h.box, 'cover_box', h.shown ? 'critical' : 'warning', `${cap(coverName(h))} over writing on the scan`, h.shown ? `Typed on top: “${h.shown}”` : 'Nothing typed on top');
    } else if (h.shown) {
      region(p, h.page, h.box, 'cover_box', 'warning', `${cap(coverName(h))} on the scan (couldn’t read underneath)`, `Typed on top: “${h.shown}”`);
    }
    if (h.state === 'ink' && evidence.length < 8) {
      evidence.push({
        page: h.page, rect: roundBox(h.box), kind: h.kind === 'typed' ? 'typed' : 'scan',
        label: h.kind === 'typed' ? 'Typed over the scan' : h.shown ? `Covered with ${coverName(h)} and retyped` : `Covered with ${coverName(h)}`,
        ...(h.hidden ? { hiddenText: h.hidden } : {}), ...(h.shown ? { shownText: h.shown } : {}),
        ...(h.image ? { image: h.image } : {}), inkPct: pct(h),
      });
    }
  }

  // 4c. White boxes between pieces of text, found in the raw drawing
  // commands. Pages already measured above are skipped: there we know
  // exactly what each box covers.
  let coverHits = 0; const coverPages: number[] = []; let appendedCover = false;
  const coverKeys: { page: number; key: string }[] = [];
  pages.forEach((p, i) => {
    if (concealedPages.has(i + 1) || measuredPages.has(i + 1)) return;
    p.streams.forEach((s, j) => {
      // In an added layer (j > 0) the covered text sits in an earlier layer.
      const earlierText = j > 0 && p.streams.slice(0, j).some((x) => TEXT_OP.test(x));
      const keys = coverBoxes(s, p.width, p.height, earlierText);
      if (keys.length) {
        coverHits += keys.length;
        if (!coverPages.includes(i + 1)) coverPages.push(i + 1);
        if (j > 0) appendedCover = true;
        for (const key of keys) coverKeys.push({ page: i + 1, key });
      }
    });
  });
  // Editors that "edit" text usually append a new drawing layer: white box over
  // the old value, new text on top. In an added layer or a later save it's strong.
  const coverInChangedVersion = revisions.some((r) => (r.kind === 'content' || r.kind === 'graphics') && [...r.pagesChanged, ...r.pagesGraphicsOnly].some((pg) => coverPages.includes(pg)));
  if (coverHits) {
    const strong = appendedCover || coverInChangedVersion;
    flag({
      sev: strong ? 'critical' : 'info', code: 'COVER_BOX',
      title: `White box drawn over text, with new text on top (${pageList(coverPages)})`,
      desc: strong
        ? 'A white box was drawn over existing text and new text was written on it, in a layer added after the page was made. This is how values get covered and retyped.'
        : 'A white box sits between pieces of text. Many generators draw table cells this way, so on its own it’s just a note.',
      pts: strong ? 40 : 4,
    });
    if (strong) {
      for (const c of coverKeys) {
        const p = pages[c.page - 1];
        const rect = layoutOf(p).rects.find((x) => x.white && x.filled && x.key === c.key);
        if (rect) region(p, c.page, rect.box, 'cover_box', 'critical', 'White box over the original text', 'New text was written on top of it');
      }
    }
  }

  // 4d. An earlier copy of a page left inside the file. Pages whose change
  // already shows as a later saved version are skipped (same edit).
  let copies: EarlierCopy[] = [];
  try { copies = earlierCopies(doc, pages); } catch { copies = []; }
  const revPages = new Set(revisions.flatMap((r) => [...r.pagesChanged, ...r.pagesGraphicsOnly]));
  for (const c of copies.filter((x) => !revPages.has(x.page))) {
    const changed = c.changes.filter((x) => x.kind === 'changed' && readableOnly(x.before) && readableOnly(x.after));
    const added = c.changes.filter((x) => x.kind === 'added' && readableOnly(x.after));
    const removed = c.changes.filter((x) => x.kind === 'removed' && readableOnly(x.before));
    const strong = changed.length > 0 || (c.addedCovers.length > 0 && (added.length > 0 || concealedPages.has(c.page)));
    // A few words added to a full page is an edit; many lines added is
    // a template being filled in.
    const few = !strong && added.length + removed.length > 0 && added.length + removed.length <= 3 && linesOf(c.old).length >= 8;
    const parts: string[] = [];
    if (c.addedCovers.length) parts.push(c.addedCovers.length === 1 ? 'a white box' : `${c.addedCovers.length} white boxes`);
    for (const x of changed.slice(0, 2)) parts.push(`${q(x.before)} changed to ${q(x.after)}`);
    for (const x of added.slice(0, 3)) parts.push(`the text ${q(x.after.slice(0, 60))}`);
    for (const x of removed.slice(0, 2)) parts.push(`${q(x.before.slice(0, 60))} removed`);
    const list = parts.length <= 1 ? parts[0] || 'new drawing' : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
    flag(strong || few ? {
      sev: strong ? 'critical' : 'warning', code: 'EARLIER_COPY_OF_PAGE',
      title: `An earlier copy of page ${c.page} is still inside the file. Since then: ${list}`,
      desc: `The program that last wrote this PDF left the page’s earlier drawing inside it, unused. Compared with that copy, the page now has ${list}. None of this shows when you open the file.`,
      pts: strong ? 45 : 20,
    } : {
      sev: 'info', code: 'EARLIER_COPY_OF_PAGE',
      title: `Page ${c.page} was filled in from an earlier copy that’s still inside the file`,
      desc: `Programs that fill in a template leave the blank page behind like this. Added since: ${list}.`,
      pts: 4,
    });
    if (!strong && !few) continue;
    const p = pages[c.page - 1];
    // One marker per spot: a cover-up already marked above is the same edit.
    const free = (b: Box) => !regions.some((g) => g.page === c.page && overlapRatio(g.rect as Box, b) > 0.6);
    for (const x of changed) if (x.boxNew && free(x.boxNew)) region(p, c.page, x.boxNew, 'text_changed', 'critical', 'Text changed since the earlier copy', `“${x.before}” → “${x.after}”`);
    for (const x of added) if (x.boxNew && free(x.boxNew)) region(p, c.page, x.boxNew, 'text_changed', strong ? 'critical' : 'warning', 'Text added since the earlier copy', `Reads “${x.after}”`);
    for (const x of removed) if (x.boxOld && free(x.boxOld)) region(c.old, c.page, x.boxOld, 'text_removed', 'warning', 'Text removed since the earlier copy', `Used to read “${x.before}”`);
    for (const b of c.addedCovers) if (free(b)) region(p, c.page, b, 'drawing_added', 'critical', 'White box added since the earlier copy', 'Covers whatever was underneath it');
    for (const x of changed.slice(0, 3)) {
      if (evidence.length < 8 && x.boxNew) evidence.push({ page: c.page, rect: roundBox(x.boxNew), kind: 'text', label: 'Earlier copy of the page vs. now', hiddenText: x.before, shownText: x.after });
    }
  }

  // ---- 5. Typed text boxes and other markup (final file) ----
  const freeText = pages.flatMap((p, i) => p.freeTextContents.map((c) => ({ page: i + 1, text: c })));
  if (freeText.length && !flags.some((f) => f.code === 'VERSION_MARKUP_ADDED')) {
    flag({
      sev: 'warning', code: 'FREETEXT_OVERLAY',
      title: `Text box typed on top of the page (${pageList(Array.from(new Set(freeText.map((f) => f.page))))})`,
      desc: `Someone added a typed text box${freeText[0].text ? ` reading “${freeText[0].text}”` : ''}. It can sit on top of the original value — click it in a PDF viewer to see what’s underneath.`,
      pts: 20,
    });
  }
  pages.forEach((p, i) => {
    for (const a of p.annotRects) {
      if (a.sub === 'FreeText' && a.rect) region(p, i + 1, a.rect, 'overlay', 'warning', 'Typed text box on top of the page', a.contents ? `Reads “${a.contents}”` : undefined);
    }
  });
  const widgets = pages.reduce((n, p) => n + p.annots.filter((a) => a === 'Widget').length, 0);
  if (widgets) ok('FORM_FIELDS', `Fillable form (${widgets} field${widgets === 1 ? '' : 's'})`, 'Form fields are meant to be filled in after the document is made. That’s normal.');

  // ---- 6. Invisible text ----
  const invisible = pages.map((p, i) => ({ i: i + 1, inv: p.streams.some((s) => /(?:^|\s)3\s+Tr\b/.test(s)), img: p.hasImage })).filter((x) => x.inv);
  const ocr = invisible.filter((x) => x.img);
  const hidden = invisible.filter((x) => !x.img);
  if (ocr.length) ok('OCR_LAYER', `Scanned page with a searchable text layer (${pageList(ocr.map((x) => x.i))})`, 'Invisible text over a scanned image is how OCR makes scans searchable. Normal.');
  if (hidden.length) {
    flag({ sev: 'warning', code: 'INVISIBLE_TEXT', title: `Invisible text on ${pageList(hidden.map((x) => x.i))}`, desc: 'The page contains text that’s drawn invisibly, with no scanned image behind it. It can be used to hide or plant content that copy-paste and search will pick up.', pts: 15 });
    for (const h of hidden) {
      const p = pages[h.i - 1];
      for (const m of mergeBoxes(layoutOf(p).runs.filter((r) => r.invisible).map((r) => ({ box: r.box, text: r.text })), 8)) {
        region(p, h.i, m.box, 'invisible_text', 'warning', 'Invisible text', m.text ? `Hidden text reads “${m.text}”` : undefined);
      }
    }
  }
  touchPages.forEach((pg) => {
    const p = pages[pg - 1];
    for (const m of mergeBoxes(layoutOf(p).runs.filter((r) => r.touchup).map((r) => ({ box: r.box, text: r.text })), 8)) {
      region(p, pg, m.box, 'touchup', 'critical', 'Retyped with Acrobat “Edit Text”', m.text ? `Reads “${m.text}”` : undefined);
    }
  });

  // ---- 7. Leftover duplicate objects (single-save files) ----
  if (laterSaves === 0) {
    const dupes = Array.from(raw.objCounts.values()).filter((n) => n > 1).length;
    if (dupes >= 2) {
      flag({ sev: 'warning', code: 'DUPLICATE_OBJECTS', title: `${dupes} leftover duplicate objects`, desc: 'The same internal objects appear more than once without a matching later save. Editing tools sometimes leave old copies behind.', pts: 12 });
    }
  }
  if (raw.genAbove0 > 0) {
    flag({ sev: 'info', code: 'OBJECT_GENERATIONS', title: 'Reused internal object numbers', desc: 'Some objects were deleted and their numbers reused, which happens when a file is edited and re-saved.', pts: 4 });
  }

  // ---- 8. Document IDs ----
  try {
    const id = (doc.context as any).trailerInfo?.ID;
    const parts = id instanceof PDFArray ? id.asArray().map((v) => (v instanceof PDFHexString || v instanceof PDFString ? v.asString() : '')) : [];
    if (parts.length === 2 && parts[0] && parts[1]) {
      if (parts[0] !== parts[1]) {
        // Expected when later saves exist; on its own it means the file was
        // rewritten by a program that kept the original ID.
        if (laterSaves === 0) flag({ sev: 'warning', code: 'DOCUMENT_ID_CHANGED', title: 'Document ID shows it was changed after creation', desc: 'PDFs carry two IDs: one from creation and one updated on each save. Here they differ, so a program re-saved the file after it was first made.', pts: 12 });
      } else {
        ok('DOCUMENT_ID_SAME', 'Document ID unchanged since creation', 'The file’s “created” and “last saved” IDs are the same.');
      }
    }
  } catch { /* no IDs */ }

  // ---- 9. Dates ----
  const now = Date.now();
  if (creationDate && modificationDate && Date.parse(modificationDate) < Date.parse(creationDate) - 60_000) {
    flag({ sev: 'critical', code: 'IMPOSSIBLE_DATES', title: 'Last-modified date is before the creation date', desc: 'That can’t happen naturally — the dates were set by hand or by a tool that rewrote them.', pts: 30 });
  }
  for (const [label, iso] of [['creation', creationDate], ['modified', modificationDate]] as const) {
    if (iso && Date.parse(iso) > now + 2 * 86_400_000) {
      flag({ sev: 'warning', code: 'FUTURE_DATE', title: `The ${label} date is in the future (${fmtDate(iso)})`, desc: 'A future date means the dates were set by hand or the computer’s clock was wrong.', pts: 15 });
    }
  }
  if (creationDate && modificationDate) {
    const diffMs = Date.parse(modificationDate) - Date.parse(creationDate);
    const days = diffMs / 86_400_000;
    const versionsExplain = revisions.length > 0;
    // One save made from an older template (a fillable ACORD form, a
    // company rate con template) keeps the template's creation date. Online
    // editors are caught by their own checks above.
    const fromTemplate = !editorHit(producer) && ((finalPrint?.formValues.size ?? 0) > 0 || isLegitProducer(producer));
    if (days > 30 && !versionsExplain && fromTemplate) {
      flag({ sev: 'info', code: 'MADE_FROM_TEMPLATE', title: `Created from a file made ${Math.floor(days)} days earlier`, desc: 'It was saved once, from a template or form created earlier. Normal for forms and company templates.', pts: 0 });
    } else if (days > 30 && !versionsExplain) {
      flag({ sev: 'warning', code: 'EDITED_LONG_AFTER_CREATION', title: `Re-saved ${Math.floor(days)} days after it was created`, desc: 'The file was saved again weeks after it was made. Documents like rate cons and certificates are rarely changed that long after.', pts: 20 });
    } else if (days > 1 && !versionsExplain) {
      flag({ sev: 'info', code: 'EDITED_AFTER_CREATION', title: `Re-saved ${Math.floor(days)} day${Math.floor(days) === 1 ? '' : 's'} after it was created`, desc: 'Could be a correction. Check the amounts match what you agreed.', pts: 8 });
    } else if (diffMs >= 0 && diffMs <= 60_000) {
      ok('DATES_CONSISTENT', 'Created and last saved at the same time', 'The creation and modification dates match — typical of a document generated in one go.');
    }
  }

  // ---- 10. XMP vs Info, and edit history ----
  if (xmp) {
    const infoProd = (producer || '').toLowerCase();
    const xmpProd = (xmp.producer || '').toLowerCase();
    if (infoProd && xmpProd && infoProd !== xmpProd && !infoProd.includes(xmpProd) && !xmpProd.includes(infoProd)) {
      flag({ sev: 'warning', code: 'XMP_PRODUCER_MISMATCH', title: 'The two metadata blocks disagree on the producing software', desc: `One says “${producer}”, the other “${xmp.producer}”. A second program saved the file and only updated one of them.`, pts: 12 });
    }
    if (xmp.modifyDate && modificationDate && Math.abs(Date.parse(xmp.modifyDate) - Date.parse(modificationDate)) > 5 * 60_000) {
      flag({ sev: 'info', code: 'XMP_DATE_MISMATCH', title: 'The two metadata blocks disagree on the last-saved date', desc: `One says ${fmtDate(modificationDate)}, the other ${fmtDate(new Date(xmp.modifyDate).toISOString())}. Usually means a second program re-saved the file.`, pts: 6 });
    }
    const agents = Array.from(new Set(xmps.flatMap((x) => x.history.map((h) => h.agent).filter(Boolean) as string[])));
    const editorInHistory = agents.map(editorHit).find(Boolean);
    if (editorInHistory) {
      flag({ sev: 'critical', code: 'XMP_HISTORY_EDITOR', title: `Edit history includes an online PDF editor (${editorInHistory})`, desc: `The file’s own edit history lists: ${agents.join(', ')}.`, pts: 35 });
    } else if (agents.length > 1) {
      flag({ sev: 'info', code: 'XMP_HISTORY_MULTIPLE', title: `Edit history lists ${agents.length} programs`, desc: `${agents.join(', ')}. Often just export plus a re-save; check it against the other findings.`, pts: 5 });
    }
  }

  // ---- 11. Producing software ----
  const editor = editorHit(producer) || editorHit(creator) || editorHit(xmp?.creatorTool) || editorHit(xmp?.producer);
  if (editor && !flags.some((f) => f.code === 'XMP_HISTORY_EDITOR')) {
    flag({ sev: 'critical', code: 'SUSPICIOUS_EDITOR', title: `Saved with an online PDF editor (${producer || creator || editor})`, desc: 'Free online PDF editors are a common way to alter a real document. Brokers and agents normally generate PDFs from their TMS or office software.', pts: 40 });
  } else if (isLegitProducer(producer) || isLegitProducer(creator)) {
    ok('KNOWN_PRODUCER', `Made with ${producer || creator}`, 'Typical software for generating business documents.');
  }
  if (producer && creator && !editor) {
    const p = producer.toLowerCase(), c = creator.toLowerCase();
    if ((p.includes('acrobat') || p.includes('preview') || p.includes('quartz')) && (c.includes('word') || c.includes('excel') || c.includes('office')) && laterSaves === 0) {
      flag({ sev: 'info', code: 'CREATOR_PRODUCER_MISMATCH', title: 'Made in one program, saved by another', desc: `Created in ${creator}, last saved by ${producer}. Often just print-to-PDF, but it’s also what downloading and re-saving looks like.`, pts: 6 });
    }
  }
  if (!creationDate && !modificationDate && !producer && !creator && !author && !xmp) {
    flag({ sev: 'warning', code: 'METADATA_STRIPPED', title: 'No metadata at all', desc: 'Most business software records when and how a PDF was made. Some simple generators don’t, but stripping it is also how an editing tool gets hidden. On its own it’s only worth a look.', pts: 12 });
  }
  const script = scriptTool(producer) || scriptTool(creator) || scriptTool(xmp?.producer) || scriptTool(xmp?.creatorTool)
    || revisions.map((r) => scriptTool(r.producer)).find(Boolean) || null;
  if (script) {
    flag({ sev: 'warning', code: 'SCRIPT_LIBRARY', title: `Saved by a programming library (${script})`, desc: 'Brokers’ systems and PDF apps don’t save files with this. Scripts do, including the ones AI chat assistants (ChatGPT and others) run when someone asks them to edit a PDF. On its own it doesn’t prove an edit.', pts: 12 });
  }

  // ---- 11b. Content Credentials (C2PA): the label AI tools attach ----
  if (creds) {
    const i = creds.info;
    const name = credsName;
    const kindTxt = i.sourceTypes.filter((s) => /Algorithmic|Synthetic/.test(s)).map(sourceTypeLabel)[0];
    const when = i.when && !isNaN(Date.parse(i.when)) ? ` on ${fmtDate(new Date(i.when).toISOString())}` : '';
    if (i.ai && creds.where === 'file') {
      flag({
        sev: 'critical', code: 'AI_CONTENT_CREDENTIALS',
        title: `The file’s own label says it was made by AI${name ? ` (${name})` : ''}`,
        desc: `This PDF carries Content Credentials (C2PA), a label AI tools attach to the files they produce. It names ${name || 'an AI model'}${kindTxt ? ` and marks the content as ${kindTxt}` : ''}${when}. Rate cons and insurance certificates come from the sender’s own software, not from an AI tool, so treat every number in this one as unconfirmed until the sender confirms it. The label is easy to remove, so a file without one proves nothing.`,
        pts: 45,
      });
    } else if (i.ai && creds.fullPage) {
      flag({
        sev: 'critical', code: 'AI_IMAGE_PAGE',
        title: `The picture that makes up ${creds.pages.length ? pageList(creds.pages) : 'a page'} was made by AI${name ? ` (${name})` : ''}`,
        desc: `It carries Content Credentials (C2PA) from ${name || 'an AI image tool'}${kindTxt ? `, marked as ${kindTxt}` : ''}${when}. A real scan comes from a scanner or a phone camera; this page is a picture an AI tool produced or edited, so every number on it is unconfirmed until the sender confirms it.`,
        pts: 45,
      });
    } else if (i.ai) {
      flag({
        sev: 'warning', code: 'AI_IMAGE',
        title: `An image on ${creds.pages.length ? pageList(creds.pages) : 'the page'} was made by AI${name ? ` (${name})` : ''}`,
        desc: `It carries Content Credentials (C2PA) from ${name || 'an AI image tool'}${when}. Logos are sometimes AI-made; check it isn’t covering or standing in for part of the document.`,
        pts: 15,
      });
    } else if (i.actions.some((a) => /^c2pa\.(edited|filtered|color_adjustments|cropped|resized|placed|removed|redacted)/.test(a))) {
      flag({
        sev: 'warning', code: 'CONTENT_CREDENTIALS_EDIT',
        title: `Its Content Credentials record an edit${name ? ` (${name})` : ''}`,
        desc: `The file’s Content Credentials (C2PA) list these steps: ${i.actions.map((a) => a.replace(/^c2pa\./, '').replace(/_/g, ' ')).join(', ')}. Check what was changed.`,
        pts: 10,
      });
    } else {
      ok('CONTENT_CREDENTIALS', `Content Credentials${name ? `: made with ${name}` : ''}`, 'The file carries a Content Credentials (C2PA) label. It names no AI tool and no edits.');
    }
  } else if (packets.some((x) => /digitalsourcetype\/(?:trainedAlgorithmicMedia|compositeWithTrainedAlgorithmicMedia)/i.test(x))) {
    flag({
      sev: 'critical', code: 'AI_CONTENT_CREDENTIALS',
      title: 'The file’s metadata says it was made by AI',
      desc: 'Its metadata marks the content as made by a trained AI model (IPTC “digital source type”). Rate cons and insurance certificates come from the sender’s own software, so treat every number in this one as unconfirmed until the sender confirms it.',
      pts: 45,
    });
  }

  // ---- 12. Fonts ----
  const subsetsByFamily = new Map<string, Set<string>>();
  pages.forEach((p, i) => {
    for (const f of p.fonts) {
      const m = f.match(/^([A-Z]{6})\+(.+)$/);
      if (!m) continue;
      const key = `${i}:${m[2]}`;
      if (!subsetsByFamily.has(key)) subsetsByFamily.set(key, new Set());
      subsetsByFamily.get(key)!.add(m[1]);
    }
  });
  const dupFamilies = Array.from(subsetsByFamily.entries()).filter(([, s]) => s.size > 1).map(([k]) => k.split(':').slice(1).join(':'));
  if (dupFamilies.length) {
    flag({ sev: 'warning', code: 'FONT_SUBSETS', title: `Same font embedded twice on one page (${Array.from(new Set(dupFamilies)).slice(0, 2).join(', ')})`, desc: 'When text is added in a separate editing session the font is often embedded a second time. Worth comparing the text in that font.', pts: 12 });
  } else if (pages.some((p) => p.fonts.some((f) => /^[A-Z]{6}\+/.test(f)))) {
    ok('FONTS_NORMAL', 'Fonts look consistent', 'Each font is embedded once per page — no sign of text added in a separate session.');
  }

  // ---- 13. JavaScript ----
  if (raw.hasJavaScript && raw.formScriptsOnly) {
    ok('FORM_SCRIPTS', 'Only form formatting scripts', 'Fillable forms carry small built-in scripts that format numbers and dates. Nothing else runs.');
  } else if (raw.hasJavaScript) {
    flag({ sev: 'warning', code: 'JAVASCRIPT', title: 'Contains JavaScript', desc: 'Business documents like rate cons and certificates don’t need scripts. Don’t open it in a browser plugin you don’t trust.', pts: 15 });
  }
  if (encryptedContent && !laterSaves) {
    ok('ENCRYPTED', 'Password-protected or permission-locked', 'Some page checks couldn’t run because the content is encrypted. Locking a PDF is common and not suspicious by itself.');
  }

  // ---- score & verdict ----
  const raw100 = flags.reduce((s, f) => s + f.pts, 0);
  const legit = isLegitProducer(producer) || isLegitProducer(creator);
  const score = Math.min(100, Math.max(0, legit && !flags.some((f) => f.sev === 'critical') ? raw100 - 5 : raw100));
  // Any single warning worth 15+ (typed text on top, invisible text, a
  // later markup save…) makes it at least "worth a closer look", whatever
  // the producer bonus does to the score.
  const verdict: PdfForensics['verdict'] = score >= 50 || flags.some((f) => f.sev === 'critical' && f.pts >= 40)
    ? 'likely_tampered'
    : score >= 20 || flags.some((f) => f.sev !== 'info' && f.pts >= 15) ? 'suspicious' : 'clean';
  const aiMade = flags.some((f) => f.code === 'AI_CONTENT_CREDENTIALS' || f.code === 'AI_IMAGE_PAGE');
  const edited = flags.some((f) => f.sev === 'critical' && f.code !== 'AI_CONTENT_CREDENTIALS' && f.code !== 'AI_IMAGE_PAGE');
  const summary = verdict === 'likely_tampered'
    ? aiMade && !edited
      ? 'This file says it was made by AI. See the details below.'
      : `Strong signs this PDF was changed after it was made${aiMade ? ', and it says it was made by AI' : ''}. See what changed below.`
    : verdict === 'suspicious'
      ? 'Some things worth a closer look, but no proof of editing.'
      : scannedPages.length
        ? 'No signs of editing in the file itself. It’s a scan, so read what this check can’t see below.'
        : 'No signs of editing. Everything we checked looks normal.';

  // Matching IDs, consistent dates or a known producer don't vouch for a file
  // with a red flag: an editor can leave all of them untouched.
  const hasCritical = flags.some((f) => f.sev === 'critical');
  const shownNormal = hasCritical
    ? normal.filter((n) => !['DOCUMENT_ID_SAME', 'DATES_CONSISTENT', 'LATER_SAVES_BENIGN', 'SINGLE_SAVE', 'FONTS_NORMAL', 'KNOWN_PRODUCER'].includes(n.code))
    : normal;

  const limits: string[] = [];
  if (scannedPages.length) {
    limits.push(`${cap(pageList(scannedPages))} ${scannedPages.length === 1 ? 'is a scanned or photographed picture' : 'are scanned or photographed pictures'}. We checked everything drawn on top of ${scannedPages.length === 1 ? 'it' : 'them'}, but a change made to the picture itself before it went into the PDF (in a photo editor or an AI image tool) leaves no trace in the file. Confirm the rate with the broker.`);
  }
  if (scanHits.some((h) => h.state === 'unknown') && !unreadable.length) {
    const why = scanHits.find((h) => h.state === 'unknown')?.why;
    limits.push(`We couldn’t read the scanned picture${why ? ` (${why})` : ''}, so we couldn’t check what any box on it covers.`);
  }

  return {
    metadata: {
      creationDate, modificationDate, producer, creator, author, title, subject, keywords, pdfVersion,
      pageCount: doc.getPageCount(), fileSizeBytes: buffer.length,
      xmpCreatorTool: xmp?.creatorTool || null, xmpProducer: xmp?.producer || null,
    },
    flags: flags.sort((a, b) => b.pts - a.pts),
    normal: shownNormal,
    revisions: revisions.length ? revisions : undefined,
    regions: regions.length ? dedupeRegions(regions) : undefined,
    evidence: evidence.length ? evidence : undefined,
    contentCredentials: creds ? { ...creds.info, where: creds.where } : undefined,
    limits: limits.length ? limits : undefined,
    fileSha256: sha(buffer),
    summary,
    score,
    verdict,
  };
}

// The result without the pictures of what's under each cover-up: for
// anything that's stored (history, emails), since we don't keep pieces of
// people's files.
export function withoutEvidenceImages<T extends { evidence?: ForensicEvidence[] } | null | undefined>(r: T): T {
  if (!r || !r.evidence) return r;
  return { ...r, evidence: r.evidence.map(({ image: _image, ...e }) => e) };
}
