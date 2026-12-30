// Retrieval tools over free public APIs, plus a guarded fetcher for web pages.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { decode, htmlToText, norm, stripTags } from "./text.ts";

export type Doc = { kind: string; title: string; url: string; text: string; date?: string; authors?: string };
export const KINDS = ["wikipedia", "arxiv", "europepmc", "openalex", "crossref", "federalregister", "wikivoyage"] as const;
const UA = "Citehold/0.1 (https://github.com/MichaelOG-pow/citehold; open-source research agent)";

async function get(url: string, ms = 15000): Promise<Response> {
  let last: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(ms) });
      if (r.ok) return r;
      last = new Error("HTTP " + r.status + " from " + new URL(url).host);
      if (r.status < 500 && r.status !== 429) break;
    } catch (e) { last = e; if (i >= 1) break; }
    if (i < 2) await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
  }
  throw last;
}
const json = async (url: string) => (await get(url)).json() as Promise<any>;
const enc = encodeURIComponent;

// Wikimedia throttles bursts, so requests are queued and pages are cached per process.
let wikiQueue: Promise<unknown> = Promise.resolve();
const wikiCache = new Map<string, Promise<any>>();
function wikiGet(url: string): Promise<any> {
  let p = wikiCache.get(url);
  if (!p) {
    p = wikiQueue.then(async () => {
      for (let i = 0; ; i++) {
        const d = await json(url);
        if (!d.error) return d;
        if (i >= 2 || !/busy|ratelimit|maxlag/i.test(d.error.code + " " + d.error.info)) throw new Error("Wikimedia: " + (d.error.info ?? d.error.code));
        await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
      }
    });
    wikiQueue = p.catch(() => { wikiCache.delete(url); });
    wikiCache.set(url, p);
  }
  return p;
}

async function mediawiki(host: string, kind: string, q: string, n: number): Promise<Doc[]> {
  const api = "https://" + host + "/w/api.php?format=json&formatversion=2&";
  const s = await wikiGet(api + "action=query&list=search&srlimit=" + n + "&srsearch=" + enc(q));
  const hits: any[] = s.query?.search ?? [];
  const docs: Doc[] = [];
  let err: unknown;
  for (const h of hits) {
    try {
      const d = await wikiGet(api + "action=query&prop=extracts&explaintext=1&exsectionformat=plain&pageids=" + h.pageid);
      const p = d.query?.pages?.[0];
      if (!p?.extract) continue;
      const text = p.extract.split(/\n(?:References|External links|Further reading|See also|Notes)\n/)[0].slice(0, 150000);
      docs.push({ kind, title: p.title, url: "https://" + host + "/wiki/" + enc(p.title.replace(/ /g, "_")).replace(/%28/g, "(").replace(/%29/g, ")").replace(/%2C/g, ","), text });
    } catch (e) { err = e; }
  }
  if (!docs.length && err) throw err;
  return docs;
}

async function arxiv(q: string, n: number): Promise<Doc[]> {
  const words = q.replace(/[^\p{L}\p{N}\s-]/gu, " ").split(/\s+/).filter(Boolean).slice(0, 6);
  if (!words.length) return [];
  const run = async (op: string) => (await get("https://export.arxiv.org/api/query?max_results=" + n + "&search_query=" + enc(words.map((w) => "all:" + w).join(op)), 20000)).text();
  let xml = await run(" AND ");
  if (!xml.includes("<entry>") && words.length > 2) xml = await run(" OR ");
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => {
    const tag = (t: string) => stripTags(e.match(new RegExp("<" + t + "[^>]*>([\\s\\S]*?)</" + t + ">"))?.[1] ?? "");
    const authors = [...e.matchAll(/<name>([\s\S]*?)<\/name>/g)].map((m) => decode(m[1]));
    return { kind: "arxiv", title: tag("title"), url: tag("id").replace("http://", "https://"), text: tag("summary"), date: tag("published").slice(0, 10), authors: authors.slice(0, 4).join(", ") + (authors.length > 4 ? " et al." : "") };
  }).filter((d) => d.text);
}

async function europepmc(q: string, n: number): Promise<Doc[]> {
  const d = await json("https://www.ebi.ac.uk/europepmc/webservices/rest/search?format=json&resultType=core&pageSize=" + n + "&query=" + enc("(" + q + ") AND HAS_ABSTRACT:y"));
  return (d.resultList?.result ?? []).filter((r: any) => r.abstractText).map((r: any) => ({
    kind: "europepmc", title: stripTags(r.title), url: "https://europepmc.org/article/" + r.source + "/" + r.id,
    text: stripTags(r.abstractText), date: String(r.pubYear ?? ""), authors: String(r.authorString ?? "").slice(0, 120),
  }));
}

async function openalex(q: string, n: number): Promise<Doc[]> {
  const key = process.env.OPENALEX_API_KEY ? "&api_key=" + enc(process.env.OPENALEX_API_KEY) : "";
  const d = await json("https://api.openalex.org/works?per-page=" + n + "&filter=has_abstract:true&search=" + enc(q) + key);
  return (d.results ?? []).map((w: any) => {
    const arr: string[] = [];
    for (const [word, pos] of Object.entries(w.abstract_inverted_index ?? {})) for (const i of pos as number[]) arr[i] = word;
    return { kind: "openalex", title: stripTags(w.title ?? ""), url: w.doi ?? w.id, text: norm(arr.filter(Boolean).join(" ")), date: String(w.publication_year ?? ""), authors: (w.authorships ?? []).slice(0, 4).map((a: any) => a.author?.display_name).join(", ") };
  }).filter((x: Doc) => x.text && x.title);
}

async function crossref(q: string, n: number): Promise<Doc[]> {
  const d = await json("https://api.crossref.org/works?rows=" + n + "&filter=has-abstract:true&select=DOI,title,abstract,author,issued,URL&query=" + enc(q));
  return (d.message?.items ?? []).map((w: any) => ({
    kind: "crossref", title: stripTags(w.title?.[0] ?? ""), url: "https://doi.org/" + w.DOI, text: stripTags(w.abstract ?? ""),
    date: String(w.issued?.["date-parts"]?.[0]?.[0] ?? ""), authors: (w.author ?? []).slice(0, 4).map((a: any) => [a.given, a.family].filter(Boolean).join(" ")).join(", "),
  })).filter((x: Doc) => x.text && x.title);
}

async function federalregister(q: string, n: number): Promise<Doc[]> {
  const d = await json("https://www.federalregister.gov/api/v1/documents.json?per_page=" + (n + 3) + "&conditions%5Bterm%5D=" + enc(q));
  return (d.results ?? []).filter((r: any) => r.abstract).slice(0, n).map((r: any) => ({
    kind: "federalregister", title: norm(r.title), url: r.html_url, text: stripTags(r.abstract), date: r.publication_date ?? "",
    authors: (r.agencies ?? []).map((a: any) => a.name).filter(Boolean).join(", "),
  }));
}

export async function search(kind: string, q: string, n = 2): Promise<Doc[]> {
  switch (kind) {
    case "wikipedia": return mediawiki("en.wikipedia.org", kind, q, n);
    case "wikivoyage": return mediawiki("en.wikivoyage.org", kind, q, n);
    case "arxiv": try { return await arxiv(q, n); } catch { return openalex(q, n); }
    case "europepmc": return europepmc(q, n);
    case "crossref": return crossref(q, n);
    case "federalregister": return federalregister(q, n);
    case "openalex": try { return await openalex(q, n); } catch { return crossref(q, n); }
    default: return [];
  }
}

export function isPrivateIp(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^::ffff:/, "");
  if (isIP(v) === 4) {
    const [a, b] = v.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19) && process.env.CITEHOLD_ALLOW_FAKE_IP !== "1");
  }
  return v === "::" || v === "::1" || /^(fc|fd|fe[89ab]|ff)/.test(v) || !/^[23]/.test(v);
}

async function assertPublic(u: URL) {
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || (u.port && !["80", "443"].includes(u.port))) throw new Error("URL not allowed");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error("URL resolves to a non-public address");
}

/** Fetch a public web page as text. Redirects are re-validated and the body is capped. */
export async function fetchPage(raw: string): Promise<Doc> {
  let u = new URL(raw);
  for (let hop = 0; hop < 5; hop++) {
    await assertPublic(u);
    const r = await fetch(u, { redirect: "manual", headers: { "user-agent": UA, accept: "text/html,text/plain" }, signal: AbortSignal.timeout(12000) });
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) { u = new URL(r.headers.get("location")!, u); continue; }
    if (!r.ok) throw new Error("HTTP " + r.status + " from " + u.host);
    const ct = r.headers.get("content-type") ?? "";
    if (!/text\/(html|plain)|xhtml/.test(ct)) throw new Error("unsupported content type " + ct.split(";")[0]);
    const reader = r.body!.getReader();
    const chunks: Uint8Array[] = []; let size = 0;
    while (size < 1_500_000) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); size += value.length; }
    reader.cancel().catch(() => {});
    const body = Buffer.concat(chunks).toString("utf8");
    const { title, text } = ct.includes("text/plain") ? { title: u.host + u.pathname, text: body } : htmlToText(body);
    if (text.length < 300) throw new Error("too little readable text at " + u.host);
    return { kind: "web", title: title || u.host, url: u.toString(), text: text.slice(0, 120000) };
  }
  throw new Error("too many redirects");
}

/** Optional general web search when a Tavily key is configured. */
export async function webSearch(q: string, n = 3): Promise<Doc[]> {
  const key = process.env.TAVILY_API_KEY;
  if (!key) return [];
  const r = await fetch("https://api.tavily.com/search", { method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json" }, body: JSON.stringify({ query: q, max_results: n, include_raw_content: true }), signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error("HTTP " + r.status + " from Tavily");
  const d: any = await r.json();
  return (d.results ?? []).map((x: any) => ({ kind: "web", title: x.title, url: x.url, text: String(x.raw_content || x.content || "").slice(0, 80000) })).filter((x: Doc) => x.text);
}
