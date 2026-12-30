// Text utilities: normalisation, passage selection and the deterministic grounding checks.

const STOP = new Set(("a an the of in on at to for from by with and or is are was were be been being it its this that these those as " +
  "what which who whom whose when where why how did does do has have had many much about into than then there their they " +
  "can could would should will may might also not no yes per according tell me explain describe give list between during after before").split(" "));

export function norm(s: string): string {
  return s.normalize("NFKC")
    .replace(/[\u2018\u2019\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201F\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u00A0\u2000-\u200B\u202F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const fold = (s: string) => norm(s).toLowerCase();

function stem(w: string): string {
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 4 && w.endsWith("ed")) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

export function terms(s: string): string[] {
  return (fold(s).match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !STOP.has(w) && (w.length > 1 || /\d/.test(w))).map(stem);
}

/** Split text into passages of roughly maxLen characters on sentence boundaries. */
export function passages(text: string, maxLen = 700): string[] {
  const out: string[] = [];
  for (const para of text.split(/\n+/)) {
    const p = norm(para);
    if (p.length < 40) continue;
    if (p.length <= maxLen) { out.push(p); continue; }
    const sents = p.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/);
    let cur = "";
    for (const s of sents) {
      if (cur && cur.length + s.length > maxLen) { out.push(cur); cur = ""; }
      cur = cur ? cur + " " + s : s;
      while (cur.length > maxLen * 1.6) { out.push(cur.slice(0, maxLen)); cur = cur.slice(maxLen); }
    }
    if (cur) out.push(cur);
  }
  return out;
}

const WANTS_BIRTH = /\b(born|birthplace|birth|hometown|grew up|raised)\b/i;
const WANTS_DATE = /\b(what|which) year\b|\bwhen\b|\bdate\b/i;
const WANTS_NUM = /\bhow (many|much|tall|high|long|far|deep|wide|old|large|big)\b|\b(height|length|number|elevation|population|cost|distance)\b/i;

/**
 * BM25-style ranking of passages against a query; always keeps the lead passage.
 * `ignore` drops words (such as the article's own title) that say nothing about which passage matters.
 */
export function selectPassages(text: string, query: string, k = 4, ignore = ""): string[] {
  const ps = passages(text);
  if (ps.length <= k) return ps;
  const skip = new Set(terms(ignore));
  const all = [...new Set(terms(query))];
  const q = all.some((t) => !skip.has(t)) ? all.filter((t) => !skip.has(t)) : all;
  const cue = WANTS_DATE.test(query) ? /\b(1[0-9]{3}|20[0-9]{2})\b/ : WANTS_NUM.test(query) ? /\d/ : null;
  const birth = WANTS_BIRTH.test(query);
  const toks = ps.map((p) => terms(p));
  const avg = toks.reduce((a, t) => a + t.length, 0) / toks.length || 1;
  const df = new Map(q.map((t) => [t, toks.filter((d) => d.includes(t)).length]));
  const scored = toks.map((d, i) => {
    let s = 0;
    for (const t of q) {
      const f = d.filter((x) => x === t).length;
      if (!f) continue;
      const n = df.get(t)!;
      const idf = Math.log(1 + (ps.length - n + 0.5) / (n + 0.5));
      s += idf * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * d.length / avg));
    }
    if (cue && s > 0 && cue.test(ps[i])) s *= 1.5;
    // Biographical facts sit early in an article and rarely repeat the question's other words.
    if (birth && /\b(was born|born (in|on|at|and|near)|birthplace|native of)\b/i.test(ps[i])) s = s * 2 + 3;
    return { i, s };
  });
  const picked = new Set<number>([0]);
  for (const { i } of [...scored].sort((a, b) => b.s - a.s)) {
    if (picked.size >= k) break;
    picked.add(i);
  }
  return [...picked].sort((a, b) => a - b).map((i) => ps[i]);
}

export function overlap(a: string, b: string): number {
  const A = new Set(terms(a));
  if (!A.size) return 0;
  const B = new Set(terms(b));
  let n = 0;
  for (const t of A) if (B.has(t)) n++;
  return n / A.size;
}

/**
 * Find the quote inside the source. Returns the exact source text, or null.
 * Accepts ellipsis-joined fragments only if every fragment is present, in order, and close together.
 */
export function locateQuote(quote: string, source: string[]): string | null {
  const q = norm(quote).replace(/^["']+|["']+$/g, "").trim();
  if (q.length < 12) return null;
  const frags = q.split(/\s*(?:\.\.\.|…|\[\.\.\.\])\s*/).map((f) => f.replace(/^[\s.,;:]+|[\s.,;:]+$/g, "")).filter(Boolean);
  if (!frags.length || frags.some((f) => f.length < 8 && frags.length > 1)) return null;
  const hay = source.map(norm);
  const candidates = [...hay, hay.join(" ")];
  for (const h of candidates) {
    const hl = h.toLowerCase();
    if (hl.length !== h.length) continue;
    let start = -1, end = 0, ok = true;
    for (const f of frags) {
      const at = hl.indexOf(f.toLowerCase(), end);
      if (at < 0 || (start >= 0 && at - end > 400)) { ok = false; break; }
      if (start < 0) start = at;
      end = at + f.length;
    }
    if (ok) return h.slice(start, end);
  }
  return null;
}

const WORDS: Record<string, string> = { zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10", eleven: "11", twelve: "12", thirteen: "13", fourteen: "14", fifteen: "15", sixteen: "16", seventeen: "17", eighteen: "18", nineteen: "19", twenty: "20", thirty: "30", forty: "40", fifty: "50", hundred: "100", first: "1", second: "2", third: "3", fourth: "4", fifth: "5", sixth: "6", seventh: "7", eighth: "8", ninth: "9", tenth: "10" };

function canonNum(n: string): string {
  let s = n.replace(/,/g, "");
  if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s.replace(/^0+(?=\d)/, "");
}

export function numbers(s: string): string[] {
  return (norm(s).match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => canonNum(n.replace(/,+$/, "")));
}

/** Numbers stated in the claim that appear nowhere in the evidence. */
export function missingNumbers(claim: string, evidence: string): string[] {
  const have = new Set(numbers(evidence));
  for (const w of fold(evidence).match(/[a-z]+/g) ?? []) if (WORDS[w]) have.add(WORDS[w]);
  return [...new Set(numbers(claim))].filter((n) => !have.has(n));
}

export function parseJson(raw: string): any {
  let s = raw.trim().replace(/^\x60\x60\x60(?:json)?\s*/i, "").replace(/\x60\x60\x60\s*$/, "");
  try { return JSON.parse(s); } catch {}
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a >= 0 && b > a) {
    s = s.slice(a, b + 1);
    try { return JSON.parse(s); } catch {}
    return JSON.parse(s.replace(/,\s*([}\]])/g, "$1"));
  }
  throw new Error("model reply contained no JSON object");
}

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "-", mdash: "-", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', hellip: "..." };
export function decode(s: string): string {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const c = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : " ";
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}

export function stripTags(s: string): string {
  return norm(decode(s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, " ")));
}

export function htmlToText(html: string): { title: string; text: string } {
  const title = stripTags(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
  let body = html.replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style|noscript|svg|nav|header|footer|aside|form|iframe|template)\b[\s\S]*?<\/\1>/gi, " ");
  const main = body.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] ?? body.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1];
  if (main && main.length > 1500) body = main;
  body = body.replace(/<\/(p|div|li|h[1-6]|tr|section|br)>|<br\s*\/?>/gi, "\n").replace(/<\/t[dh]>/gi, " | ");
  const text = body.split("\n").map(stripTags).filter((l) => l.length > 30).join("\n");
  return { title, text };
}

/** The real source sentence closest to a claim, used when a verifier paraphrased its quote. */
export function closestSentence(claim: string, source: string[]): string | null {
  let best: string | null = null, score = 0;
  for (const p of source) {
    const sents = norm(p).split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/);
    for (let i = 0; i < sents.length; i++) {
      for (const cand of [sents[i], i + 1 < sents.length ? sents[i] + " " + sents[i + 1] : ""]) {
        if (cand.length < 20 || missingNumbers(claim, cand).length) continue;
        const s = overlap(claim, cand) - cand.length / 10000;
        if (s > score) { score = s; best = cand; }
      }
    }
  }
  return score >= 0.5 ? best : null;
}

/** Statements about what the sources lack belong in the gaps list, not among the claims. */
export function isAbsenceClaim(c: string): boolean {
  return /\b(provided|given|available|retrieved|these|the) (sources?|texts?|documents?|excerpts?|passages?)\b[^.]*\b(not|no|lack|neither)\b/i.test(c)
    || /\b(no|not) (mention|mentioned|information|evidence|record|specified|provided|stated|listed)\b[^.]*\b(sources?|texts?|excerpts?|passages?)\b/i.test(c)
    || /^there (is|are) no (mention|information|record)/i.test(c)
    || /\bno (information|mention|evidence) (is|was) (available|provided|found)\b/i.test(c);
}

/** A source sentence that contains the given number, used as extra context for a claim. */
export function sentenceWithNumber(n: string, source: string[]): string | null {
  for (const p of source) for (const s of norm(p).split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/)) if (s.length >= 20 && numbers(s).includes(n)) return s;
  return null;
}
