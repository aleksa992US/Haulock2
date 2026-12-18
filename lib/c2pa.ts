// Content Credentials (C2PA): the label AI tools (ChatGPT/OpenAI, Google,
// Adobe Firefly, Microsoft…) and some editors attach to what they produce.
// It's a set of JUMBF boxes holding CBOR, carried in a PDF as an attached
// file (AFRelationship /C2PA_Manifest) or inside a JPEG's APP11 segments.
//
// We read what the label claims (who made the content, with which actions);
// we don't verify its signature. A label is the file's own statement about
// itself, and a missing label proves nothing: labels are easy to strip.

export type C2paInfo = {
  agents: string[];       // software named by the actions and the claim
  actions: string[];      // c2pa.created, c2pa.edited, …
  sourceTypes: string[];  // IPTC digital source types (trainedAlgorithmicMedia, …)
  when: string | null;    // when the first action happened, if stated
  ai: boolean;            // made or edited by a generative AI model
  aiAgent: string | null; // the AI software it names, if any
};

// Software names that mean generative AI.
const AI_NAME = /\b(openai|chatgpt|gpt[-\s]?\d|gpt-?image|gpt-?4o|dall[-\s·]?e|sora|gemini|imagen|bard|firefly|midjourney|stable[-\s]?diffusion|stability\s?ai|claude|anthropic|copilot|bing\s?image|grok|meta\s?ai|ideogram|runway|leonardo|flux|black\s?forest|perplexity|mistral|deepseek|qwen|nano\s?banana)\b/i;
// IPTC digital source types for content made by a trained (generative) model.
const AI_SOURCE = new Set(['trainedAlgorithmicMedia', 'compositeWithTrainedAlgorithmicMedia']);

const utf8 = (b: Uint8Array) => new TextDecoder('utf-8').decode(b);

// ---------- CBOR (RFC 8949), just enough to read C2PA assertions ----------

function cbor(buf: Uint8Array): unknown {
  let pos = 0;
  let items = 0;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const need = (n: number) => { if (n < 0 || pos + n > buf.length) throw new Error('cbor: truncated'); };
  const len = (info: number): number => {
    if (info < 24) return info;
    if (info === 24) { need(1); return buf[pos++]; }
    if (info === 25) { need(2); const v = dv.getUint16(pos); pos += 2; return v; }
    if (info === 26) { need(4); const v = dv.getUint32(pos); pos += 4; return v; }
    if (info === 27) { need(8); const v = dv.getUint32(pos) * 2 ** 32 + dv.getUint32(pos + 4); pos += 8; return v; }
    if (info === 31) return -1; // indefinite length
    throw new Error('cbor: bad length');
  };
  const item = (depth: number): unknown => {
    if (depth > 48 || ++items > 50_000) throw new Error('cbor: too deep');
    need(1);
    const b = buf[pos++];
    const major = b >> 5, info = b & 31;
    switch (major) {
      case 0: return len(info);
      case 1: return -1 - len(info);
      case 2: case 3: {
        const n = len(info);
        if (n < 0) {
          const parts: unknown[] = [];
          while (buf[pos] !== 0xff) { parts.push(item(depth + 1)); need(1); }
          pos++;
          return major === 3 ? parts.join('') : { bytes: parts.reduce((s: number, p: any) => s + (p?.bytes || 0), 0) };
        }
        need(n);
        const bytes = buf.subarray(pos, pos + n);
        pos += n;
        return major === 3 ? utf8(bytes) : { bytes: n };
      }
      case 4: {
        const n = len(info);
        const out: unknown[] = [];
        if (n < 0) { while (buf[pos] !== 0xff) { out.push(item(depth + 1)); need(1); } pos++; }
        else for (let i = 0; i < n; i++) out.push(item(depth + 1));
        return out;
      }
      case 5: {
        const n = len(info);
        const out: Record<string, unknown> = {};
        const pair = () => { const k = item(depth + 1); out[String(k)] = item(depth + 1); };
        if (n < 0) { while (buf[pos] !== 0xff) { pair(); need(1); } pos++; }
        else for (let i = 0; i < n; i++) pair();
        return out;
      }
      case 6: len(info); return item(depth + 1); // tag: keep the tagged value
      default:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22 || info === 23) return null;
        if (info === 25) { need(2); pos += 2; return 0; }
        if (info === 26) { need(4); const v = dv.getFloat32(pos); pos += 4; return v; }
        if (info === 27) { need(8); const v = dv.getFloat64(pos); pos += 8; return v; }
        if (info < 24) return info;
        if (info === 24) { need(1); return buf[pos++]; }
        throw new Error('cbor: bad simple value');
    }
  };
  return item(0);
}

// ---------- JUMBF (ISO 19566-5) boxes ----------

type JBox = { type: string; label?: string; children?: JBox[]; data?: Uint8Array };

function jumbf(buf: Uint8Array, start: number, end: number, depth = 0): JBox[] {
  const out: JBox[] = [];
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let p = start;
  while (p + 8 <= end && out.length < 4000) {
    let size = dv.getUint32(p);
    const type = String.fromCharCode(buf[p + 4], buf[p + 5], buf[p + 6], buf[p + 7]);
    let head = 8;
    if (size === 1) {
      if (p + 16 > end) break;
      size = dv.getUint32(p + 8) * 2 ** 32 + dv.getUint32(p + 12);
      head = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < head || p + size > end) break;
    const box: JBox = { type };
    if (type === 'jumb' && depth < 16) {
      box.children = jumbf(buf, p + head, p + size, depth + 1);
      const d = box.children.find((c) => c.type === 'jumd');
      // Description box: 16-byte type UUID, a toggles byte, then the label
      // (null-terminated) when toggle bit 1 is set.
      if (d?.data && d.data.length > 17 && d.data[16] & 0x02) {
        let e = 17;
        while (e < d.data.length && d.data[e] !== 0) e++;
        box.label = utf8(d.data.subarray(17, e));
      }
    } else {
      box.data = buf.subarray(p + head, p + size);
    }
    out.push(box);
    p += size;
  }
  return out;
}

function eachContent(boxes: JBox[], visit: (label: string, value: unknown) => void, depth = 0) {
  if (depth > 16) return;
  for (const b of boxes) {
    if (!b.children) continue;
    for (const c of b.children) {
      if (!c.data) continue;
      try {
        if (c.type === 'cbor') visit(b.label || '', cbor(c.data));
        else if (c.type === 'json') visit(b.label || '', JSON.parse(utf8(c.data)));
      } catch { /* unreadable box: skip */ }
    }
    eachContent(b.children, visit, depth + 1);
  }
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const agentName = (v: unknown): string | null => {
  if (typeof v === 'string') return str(v);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const name = str(o.name);
    const version = str(o.version);
    return name ? (version && !name.includes(version) ? `${name} ${version}` : name) : null;
  }
  return null;
};

// Reads a C2PA manifest store (the JUMBF bytes). Null when it isn't one.
export function readC2pa(bytes: Uint8Array): C2paInfo | null {
  let boxes: JBox[];
  try { boxes = jumbf(bytes, 0, bytes.length); } catch { return null; }
  const top = boxes.find((b) => b.type === 'jumb');
  if (!top || !/c2pa/i.test(top.label || '')) return null;
  const agents: string[] = [];
  const actions: string[] = [];
  const sourceTypes: string[] = [];
  let when: string | null = null;
  const addAgent = (a: string | null) => { if (a && !agents.includes(a) && agents.length < 12) agents.push(a); };
  const addSource = (s: unknown) => {
    const t = str(s);
    if (!t) return;
    const name = t.split('/').pop() || t;
    if (!sourceTypes.includes(name)) sourceTypes.push(name);
  };
  eachContent(boxes, (label, value) => {
    const v = value as Record<string, any>;
    if (!v || typeof v !== 'object') return;
    if (/^c2pa\.actions/.test(label) && Array.isArray(v.actions)) {
      for (const a of v.actions.slice(0, 50)) {
        if (!a || typeof a !== 'object') continue;
        const name = str(a.action);
        if (name && !actions.includes(name)) actions.push(name);
        addSource(a.digitalSourceType);
        addAgent(agentName(a.softwareAgent));
        if (!when && str(a.when)) when = str(a.when);
      }
    } else if (/^c2pa\.claim/.test(label)) {
      // "Adobe_Photoshop/25.0 adobe_c2pa/0.7 c2pa-rs/0.25" → "Adobe Photoshop"
      addAgent(str(v.claim_generator)?.split(/\s+/)[0]?.replace(/\/.*$/, '').replace(/_/g, ' ') || null);
      const info = Array.isArray(v.claim_generator_info) ? v.claim_generator_info : v.claim_generator_info ? [v.claim_generator_info] : [];
      for (const g of info.slice(0, 5)) addAgent(agentName(g));
    } else if (label === 'stds.schema-org.CreativeWork' || label === 'c2pa.metadata') {
      addSource(v.digitalSourceType || v['Iptc4xmpExt:DigitalSourceType']);
    }
  });
  const aiAgent = agents.find((a) => AI_NAME.test(a)) || null;
  const ai = Boolean(aiAgent) || sourceTypes.some((s) => AI_SOURCE.has(s));
  return { agents, actions, sourceTypes, when, ai, aiAgent: aiAgent || (ai ? agents[0] || null : null) };
}

// The C2PA manifest store inside a JPEG: APP11 segments ("JP" common
// identifier) holding one JUMBF box split into pieces. Each piece after the
// first repeats the box's 8-byte header, which is dropped when joining.
export function jpegC2pa(jpeg: Uint8Array): C2paInfo | null {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  const pieces = new Map<number, { seq: number; data: Uint8Array }[]>();
  let p = 2;
  while (p + 4 <= jpeg.length) {
    if (jpeg[p] !== 0xff) break;
    const marker = jpeg[p + 1];
    if (marker === 0xd9 || marker === 0xda) break; // end of image / start of scan
    if (marker === 0xff) { p += 1; continue; }
    if (marker >= 0xd0 && marker <= 0xd7) { p += 2; continue; }
    const len = (jpeg[p + 2] << 8) | jpeg[p + 3];
    if (len < 2 || p + 2 + len > jpeg.length) break;
    if (marker === 0xeb && len >= 18 && jpeg[p + 4] === 0x4a && jpeg[p + 5] === 0x50) {
      const en = (jpeg[p + 6] << 8) | jpeg[p + 7];
      const seq = ((jpeg[p + 8] << 24) >>> 0) + (jpeg[p + 9] << 16) + (jpeg[p + 10] << 8) + jpeg[p + 11];
      const list = pieces.get(en) || [];
      list.push({ seq, data: jpeg.subarray(p + 12, p + 2 + len) });
      pieces.set(en, list);
    }
    p += 2 + len;
  }
  for (const list of Array.from(pieces.values())) {
    list.sort((a, b) => a.seq - b.seq);
    const parts = list.map((x, i) => (i === 0 ? x.data : x.data.subarray(8)));
    const total = parts.reduce((s, x) => s + x.length, 0);
    if (total > 8_000_000) continue;
    const joined = new Uint8Array(total);
    let at = 0;
    for (const x of parts) { joined.set(x, at); at += x.length; }
    const info = readC2pa(joined);
    if (info) return info;
  }
  return null;
}

// Short, readable name for the IPTC source type.
export function sourceTypeLabel(s: string): string {
  if (s === 'trainedAlgorithmicMedia') return 'made by a trained AI model';
  if (s === 'compositeWithTrainedAlgorithmicMedia') return 'combined with AI-made content';
  if (s === 'algorithmicMedia') return 'made by an algorithm';
  if (s === 'compositeSynthetic') return 'combined with synthetic content';
  if (s === 'digitalCapture') return 'a photo or scan';
  if (s === 'digitalCreation' || s === 'humanEdits' || s === 'minorHumanEdits') return 'made or edited by a person';
  return s;
}
