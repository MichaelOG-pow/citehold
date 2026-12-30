// The durable research pipeline. Every step is an Omega durable-task activity recorded in a
// file journal, so a new process replays finished steps instead of running them again.
import { appendFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { FileOmegaDurableTaskJournalStore, runOmegaDurableTaskEpoch } from "@future-agi/omega-core";
import type { Crew, Usage } from "./agents.ts";
import { KINDS, type Doc } from "./sources.ts";
import { closestSentence, isAbsenceClaim, locateQuote, missingNumbers, norm, numbers, overlap, selectPassages, sentenceWithNumber } from "./text.ts";

export type Job = { id: string; question: string; urls?: string[]; mode?: "citehold" | "naive"; maxClaims?: number; maxSubquestions?: number };
export type Source = { id: string; kind: string; title: string; url: string; date: string; authors: string; passages: string[]; subquestion: number };
export type Claim = { id: string; text: string; source: string };
export type Checked = Claim & { verdict: "supported" | "rewritten" | "blocked"; final: string; quote: string; reason: string; checks: Record<string, boolean>; context?: string[] };
export type Tools = { search(kind: string, q: string, n?: number): Promise<Doc[]>; fetchPage(url: string): Promise<Doc>; webSearch(q: string): Promise<Doc[]> };

const arr = (x: any): any[] => (Array.isArray(x) ? x : []);
const str = (x: any, max = 600) => (typeof x === "string" ? norm(x).slice(0, max) : "");
// Inline citation markers such as "[S1]" are not part of the claim and must not reach the number check.
const claimText = (x: any) => str(x, 500).replace(/\s*[[(]S\d+(?:\s*,\s*S\d+)*[\])]/g, "").trim();

export function renderSources(sources: Source[]): string {
  return sources.map((s) => '<source id="' + s.id + '" title="' + s.title.replace(/"/g, "'") + '">\n' + s.passages.join("\n") + "\n</source>").join("\n\n");
}

/** Deterministic gate applied after the model verifier. Returns the exact quote or a failure. */
export function gate(text: string, quote: string, src: Source | undefined): { ok: boolean; quote: string; reason: string; checks: Record<string, boolean> } {
  const checks: Record<string, boolean> = { source_exists: !!src, quote_in_source: false, numbers_match: false, on_topic: false };
  if (!src) return { ok: false, quote: "", reason: "Cited source does not exist.", checks };
  const exact = locateQuote(quote, src.passages);
  if (!exact) return { ok: false, quote: "", reason: "The supporting quote was not found verbatim in the cited source.", checks };
  checks.quote_in_source = true;
  const missing = missingNumbers(text, exact + " " + src.title);
  if (missing.length) return { ok: false, quote: exact, reason: "Number(s) not in the supporting quote: " + missing.join(", ") + ".", checks };
  checks.numbers_match = true;
  if (overlap(text, src.passages.join(" ")) < 0.3) return { ok: false, quote: exact, reason: "The claim shares too little wording with its source.", checks };
  checks.on_topic = true;
  return { ok: true, quote: exact, reason: "", checks };
}

/** Widen a quote to the full passage sentences around it, so a clipped quote does not hide a number. */
function widen(quote: string, src: Source | undefined): string {
  if (!src) return quote;
  const exact = locateQuote(quote, src.passages);
  if (!exact) return quote;
  const p = src.passages.map(norm).find((x) => x.includes(exact));
  return p ?? exact;
}

/**
 * Numbers that only name the subject (for example "the 1940 collapse" when the user asked about it)
 * may come from elsewhere in the same source. Any other number must be in the quote or its passage.
 */
function gateWithContext(text: string, quote: string, src: Source | undefined, question: string) {
  const g = gate(text, quote, src);
  if (g.ok || !src || !g.checks.quote_in_source || g.checks.numbers_match) return g;
  const wide = widen(quote, src);
  const g2 = gate(text, wide, src);
  if (g2.ok) return g2;
  const asked = new Set(numbers(question));
  const missing = missingNumbers(text, wide + " " + src.title);
  if (missing.every((n) => asked.has(n)) && !missingNumbers(missing.join(" "), src.passages.join(" ")).length) {
    const stripped = text.replace(/\d[\d,]*(?:\.\d+)?/g, (m) => (missing.includes(numbers(m)[0]) ? "" : m));
    const g3 = gate(stripped, quote, src);
    return g3.ok ? g3 : gate(stripped, wide, src).ok ? gate(stripped, wide, src) : g;
  }
  return g;
}

export async function runPipeline(job: Job, dir: string, crew: Crew, tools: Tools, opts: { holdBefore?: string } = {}) {
  const journal = new FileOmegaDurableTaskJournalStore(join(dir, "journal.jsonl"), { maxTerminalRecords: Infinity });
  const events = join(dir, "events.jsonl");
  const emit = (e: any) => appendFileSync(events, JSON.stringify({ t: Date.now(), pid: process.pid, ...e }) + "\n");

  async function step<T>(id: string, kind: string, input: any, fn: () => Promise<{ value: T; usage?: Usage; summary?: any }>): Promise<T> {
    const t0 = Date.now();
    // A failed journal record is final, so each retry of a failed step gets a fresh epoch.
    const prior: any[] = await journal.list({ taskId: job.id, stepId: id });
    const failures = prior.filter((p) => p.status === "failed").length;
    const epochId = prior.find((p) => p.status === "succeeded")?.epochId ?? (failures ? "retry-" + failures : "main");
    const receipt: any = await runOmegaDurableTaskEpoch({
      taskId: job.id, epochId, journal, takeOverStepIds: [id],
      steps: [{
        stepId: id, stepKind: "activity", input: { question: job.question },
        handler: async () => {
          emit({ type: "start", step: id, kind });
          if (opts.holdBefore === id) await new Promise(() => setInterval(() => {}, 1000));
          const r = await fn();
          return { result: JSON.parse(JSON.stringify(r.value)), metadata: JSON.parse(JSON.stringify({ kind, ms: Date.now() - t0, ...(r.usage ? { usage: r.usage } : {}) })) };
        },
      }],
    } as any);
    const s = receipt.steps[0];
    if (s.status !== "succeeded") {
      emit({ type: "error", step: id, kind, t0, error: s.error ?? receipt.summary });
      throw new Error(id + " failed: " + (s.error ?? receipt.summary));
    }
    emit({ type: s.replayed ? "replayed" : "done", step: id, kind, t0, input, result: s.result, meta: s.metadata ?? {} });
    return s.result as T;
  }

  const finish = (result: any) => {
    writeFileSync(join(dir, "result.json.tmp"), JSON.stringify(result, null, 1));
    renameSync(join(dir, "result.json.tmp"), join(dir, "result.json"));
    emit({ type: "finished" });
    return result;
  };

  const q = job.question;
  if (job.mode === "naive") {
    const r = await step("naive", "LLM", q, async () => {
      const { data, usage } = await crew.ask("naive", q);
      return { value: { answer: str(data.answer, 2000), source: str(data.source) }, usage };
    });
    return finish({ id: job.id, question: q, mode: "naive", ...r });
  }

  const maxSub = job.maxSubquestions ?? 3;
  const maxClaims = job.maxClaims ?? 8;

  // 1. Plan
  const plan = await step("plan", "AGENT", q, async () => {
    const { data, usage } = await crew.ask("planner", "Question: " + q + "\nUse at most " + maxSub + " sub-questions (one is enough for a simple factual lookup) and at most 2 queries each.");
    let subs = arr(data.subquestions).slice(0, maxSub).map((s) => ({
      question: str(s.question, 300) || q,
      queries: arr(s.queries).map((x) => str(x, 120)).filter(Boolean).slice(0, 2),
      sources: [...new Set(arr(s.sources).filter((k) => (KINDS as readonly string[]).includes(k)))].slice(0, 2) as string[],
    }));
    if (!subs.length) subs = [{ question: q, queries: [q], sources: ["wikipedia"] }];
    for (const s of subs) { if (!s.queries.length) s.queries = [s.question]; if (!s.sources.length) s.sources = ["wikipedia"]; }
    const urls = arr(data.urls).map((u) => str(u, 400)).filter((u) => /^https:\/\//.test(u)).slice(0, 2);
    return { value: { subquestions: subs, urls }, usage };
  });

  // 2. Retrieve, one durable step per sub-question
  const sources: Source[] = [];
  const warnings: string[] = [];
  const toSource = (d: Doc, i: number, focus: string, k: number): Omit<Source, "id"> => {
    const ps = selectPassages(d.text, focus, k, d.title);
    const head = "Title: " + norm(d.title) + "." + (d.authors ? " By " + norm(d.authors) + "." : "") + (d.date ? " Published: " + d.date + "." : "");
    return { kind: d.kind, title: norm(d.title), url: d.url, date: d.date ?? "", authors: d.authors ?? "", passages: [head, ...ps], subquestion: i };
  };
  const add = (r: { docs: Omit<Source, "id">[]; warnings: string[] }) => {
    warnings.push(...r.warnings);
    for (const d of r.docs) {
      const prev = sources.find((s) => s.url === d.url);
      if (prev) { for (const p of d.passages) if (!prev.passages.includes(p) && prev.passages.length < 14) prev.passages.push(p); }
      else sources.push({ id: "S" + (sources.length + 1), ...d });
    }
  };
  const gather = async (calls: { label: string; p: () => Promise<Doc[]> }[], i: number, focus: string, k: number, cap: number) => {
    const warn: string[] = [];
    const lists = await Promise.all(calls.map(async (c) => { try { return await c.p(); } catch (e: any) { warn.push(c.label + ": " + String(e?.message ?? e).slice(0, 120)); return []; } }));
    const seen = new Set<string>(); const docs: Doc[] = [];
    for (let r = 0; r < 4; r++) for (const l of lists) { const d = l[r]; if (d && !seen.has(d.url) && docs.length < cap) { seen.add(d.url); docs.push(d); } }
    return { docs: docs.map((d) => toSource(d, i, focus, k)).filter((d) => d.passages.length > 1), warnings: warn, failed: warn.length, calls: calls.length };
  };

  const userUrls = (job.urls ?? []).slice(0, 4);
  const pageUrls = [...new Set([...userUrls, ...plan.urls])];
  if (pageUrls.length) {
    add(await step("fetch-pages", "RETRIEVER", pageUrls, async () => ({
      value: await gather(pageUrls.map((u) => ({ label: u, p: async () => [await tools.fetchPage(u)] })), 0, q, 5, 6),
    })));
  }
  for (const [i, s] of plan.subquestions.entries()) {
    const r = await step("retrieve-" + (i + 1), "RETRIEVER", s, async () => {
      const calls = s.sources.flatMap((kind: string) => s.queries.map((query: string) => ({ label: kind + " '" + query + "'", p: () => tools.search(kind, query, 2) })));
      calls.push({ label: "web", p: () => tools.webSearch(s.question) });
      const g = await gather(calls, i, q + " " + s.question, 6, 4);
      // Do not journal a total outage: failing here lets a later resume retry this step.
      if (!g.docs.length && g.failed >= calls.length - 1) throw new Error("Retrieval unavailable: " + g.warnings.join("; "));
      return { value: g };
    });
    add(r);
  }

  // 3. Draft
  const draftPrompt = (extra: string) => "Question: " + q + "\nSub-questions:\n" + plan.subquestions.map((s: any) => "- " + s.question).join("\n") +
    "\nWrite at most " + maxClaims + " claims. " + extra + "\n\n" + renderSources(sources);
  const toDraft = (d: any) => ({
    claims: arr(d.claims).map((c) => ({ text: claimText(c.text), source: str(c.source, 10) })).filter((c) => c.text && !isAbsenceClaim(c.text)).slice(0, maxClaims).map((c, i) => ({ id: "C" + (i + 1), ...c })) as Claim[],
    gaps: [...arr(d.gaps).map((g) => str(g, 300)), ...(arr(d.gaps).length ? [] : arr(d.claims).map((c) => claimText(c.text)).filter(isAbsenceClaim))].filter(Boolean).slice(0, 5),
    followup: arr(d.followup).map((g) => str(g, 120)).filter(Boolean).slice(0, 2),
    resolved: d.resolved !== false,
  });
  let draft = sources.length
    ? await step("draft", "AGENT", q, async () => { const { data, usage } = await crew.ask("researcher", draftPrompt("")); return { value: toDraft(data), usage }; })
    : { claims: [] as Claim[], gaps: [q], resolved: false, followup: [q.replace(/[?]/g, "").split(/\s+/).filter((w) => w.length > 3).slice(0, 5).join(" ")] };

  // 3b. One follow-up round: a second hop, or a recovery search when the first pass fell short
  if (!draft.resolved && !draft.followup.length && draft.gaps.length && draft.claims.length) {
    const words = draft.gaps[0].replace(/[^\p{L}\p{N}\s-]/gu, " ").split(/\s+/).filter((w) => w.length > 3);
    if (words.length) draft = { ...draft, followup: [words.slice(0, 7).join(" ")] };
  }
  if (draft.followup.length && (!draft.resolved || (draft.gaps.length && draft.claims.length < 2))) {
    const before = sources.reduce((a, s) => a + s.passages.length, 0);
    const kinds = [...new Set(["wikipedia", ...plan.subquestions.flatMap((s: any) => s.sources)])].slice(0, 2);
    const fq = draft.followup;
    add(await step("retrieve-followup", "RETRIEVER", fq, async () => ({
      value: await gather(kinds.flatMap((kind) => fq.map((query) => ({ label: kind + " '" + query + "'", p: () => tools.search(kind, query, 2) }))), 0, q + " " + fq.join(" "), 8, 4),
    })));
    if (sources.reduce((a, s) => a + s.passages.length, 0) > before) {
      const again = await step("redraft", "AGENT", q, async () => { const { data, usage } = await crew.ask("researcher", draftPrompt("This is the final pass; set followup to [].")); return { value: toDraft(data), usage }; });
      if (again.claims.length || !draft.claims.length) draft = again;
    }
  }

  // 4. Verify
  const byId = (id: string) => sources.find((s) => s.id === id);
  const verify = (id: string, claims: Claim[], allowRewrite: boolean, fixed: Record<string, string> = {}, extra: Record<string, string[]> = {}) => step(id, "EVALUATOR", claims, async () => {
    const cited = sources.filter((s) => claims.some((c) => c.source === s.id));
    const pool = allowRewrite ? sources : cited;
    const { data, usage } = await crew.ask("verifier", "Research question: " + q + (allowRewrite ? "" : '\nUse only "supported" or "unsupported".') +
      "\nClaims:\n" + claims.map((c) => c.id + " [" + c.source + "]: " + c.text + (fixed[c.id] ? '\n   Evidence to judge against (return exactly this as quote): "' + fixed[c.id] + '"' : "") + (extra[c.id] ? '\n   Also from the same source, for context: "' + extra[c.id].join('" "') + '"' : "")).join("\n") + "\n\n" + renderSources(pool));
    const value = claims.map((c) => {
      const v = arr(data.verdicts).find((x) => x?.id === c.id) ?? {};
      return { id: c.id, verdict: str(v.verdict, 20).toLowerCase() || "unsupported", source: fixed[c.id] ? c.source : str(v.source, 10) || c.source, quote: fixed[c.id] ?? str(v.quote, 1500), rewrite: allowRewrite ? claimText(v.rewrite) : "", reason: str(v.reason, 240) || (v.id ? "" : "Verifier returned no verdict.") };
    });
    return { value, usage };
  });

  const first = draft.claims.length ? await verify("verify", draft.claims, true) : [];
  const checked: Checked[] = [];
  const repairs: Claim[] = [];
  const fixed: Record<string, string> = {};
  const extra: Record<string, string[]> = {};
  for (const c of draft.claims) {
    const v = first.find((x) => x.id === c.id)!;
    const src = byId(v.source);
    if (v.verdict === "supported") {
      const g = gateWithContext(c.text, v.quote, src, q);
      if (src && !g.checks.quote_in_source) {
        // The verifier approved but did not quote verbatim. Offer it a real sentence and ask again.
        const cand = closestSentence(c.text, src.passages.slice(1));
        if (cand) { fixed[c.id] = cand; repairs.push({ ...c, source: v.source }); }
      } else if (src && g.checks.quote_in_source && !g.checks.numbers_match) {
        // The numbers may be background from elsewhere in the same source. Show both sentences to a second check.
        const more = missingNumbers(c.text, g.quote + " " + src.title).map((n) => sentenceWithNumber(n, src.passages.slice(1)));
        const uniq = [...new Set(more)] as string[];
        if (more.every(Boolean) && uniq.length <= 2) { fixed[c.id] = g.quote; extra[c.id] = uniq; repairs.push({ ...c, source: v.source }); }
      }
      checked.push({ ...c, source: v.source, verdict: g.ok ? "supported" : "blocked", final: g.ok ? c.text : "", quote: g.quote, reason: g.ok ? v.reason : g.reason, checks: g.checks });
    } else {
      const canFix = v.verdict === "partial" && v.rewrite && src;
      if (canFix) repairs.push({ id: c.id, text: v.rewrite, source: v.source });
      checked.push({ ...c, source: src ? v.source : c.source, verdict: "blocked", final: "", quote: (src && locateQuote(v.quote, src.passages)) || "", reason: v.reason || "Not supported by the source.", checks: { source_exists: !!src } });
    }
  }

  // 5. Repaired claims must pass an independent second check
  if (repairs.length) {
    const second = await verify("reverify", repairs, false, fixed, extra);
    for (const r of repairs) {
      const v = second.find((x) => x.id === r.id)!;
      const target = checked.find((c) => c.id === r.id)!;
      const requote = !!fixed[r.id];
      if (v.verdict !== "supported") { target.reason += requote ? " A second check against the closest source sentence did not confirm it." : " Proposed rewrite also failed verification."; continue; }
      if (extra[r.id]) {
        const src = byId(r.source)!;
        const g = gate(r.text, v.quote, src);
        const rest = gate(r.text.replace(/\d[\d,]*(?:\.\d+)?/g, " "), v.quote, src);
        if (rest.ok && !missingNumbers(r.text, [g.quote, src.title, ...extra[r.id]].join(" ")).length)
          Object.assign(target, { verdict: "supported", final: r.text, quote: g.quote, context: extra[r.id], reason: v.reason, checks: rest.checks });
        continue;
      }
      const g = gateWithContext(r.text, v.quote, byId(r.source), q);
      target.checks = g.checks;
      if (g.ok) Object.assign(target, { verdict: requote ? "supported" : "rewritten", final: r.text, quote: g.quote, ...(requote ? { reason: v.reason } : {}) });
      else if (!requote) target.reason += " Rewrite rejected: " + g.reason;
    }
  }

  // 6. Assemble strictly from approved claims
  const kept = checked.filter((c) => c.verdict !== "blocked");
  const body = kept.map((c) => c.final + " [" + c.source + "]").join(" ");
  const status = !kept.length ? "abstained" : draft.resolved === false ? "partial" : "answered";
  const answer = status === "answered" ? body : status === "partial" ? "I could not fully answer this from the retrieved sources. What I could verify: " + body : "I could not find verifiable evidence in the retrieved sources to answer this question.";
  return finish({
    id: job.id, question: q, mode: "citehold", status, answer,
    plan, sources, claims: checked, gaps: draft.gaps, warnings,
    stats: { drafted: checked.length, supported: checked.filter((c) => c.verdict === "supported").length, rewritten: checked.filter((c) => c.verdict === "rewritten").length, blocked: checked.filter((c) => c.verdict === "blocked").length },
  });
}
