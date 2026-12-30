import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { locateQuote, missingNumbers, parseJson, selectPassages } from "../engine/text.ts";
import { isPrivateIp, fetchPage } from "../engine/sources.ts";
import { DOC as DOC2 } from "./fakes.ts";

const worker = new URL("../engine/worker.ts", import.meta.url).pathname;
const env = { ...process.env, CITEHOLD_FAKE: "1" };
const job = () => { const d = mkdtempSync(join(tmpdir(), "citehold-")); writeFileSync(join(d, "job.json"), JSON.stringify({ id: "t1", question: "Tell me about the Example Bridge" })); return d; };
const events = (d: string) => existsSync(join(d, "events.jsonl")) ? readFileSync(join(d, "events.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const result = (d: string) => JSON.parse(readFileSync(join(d, "result.json"), "utf8"));

test("quote matching is strict", () => {
  assert.ok(locateQuote("opened to traffic in 1937", ["It opened to  traffic in 1937."]));
  assert.equal(locateQuote("opened to traffic in 1938", ["It opened to traffic in 1937."]), null);
});
test("numbers must be in evidence", () => {
  assert.deepEqual(missingNumbers("It is 1280 m and has 3 lanes", "1,280 metres, three lanes"), []);
  assert.deepEqual(missingNumbers("Built in 1999", "Built in 1998"), ["1999"]);
});
test("json parsing tolerates fences", () => assert.deepEqual(parseJson("\x60\x60\x60json\n{\"a\":1}\n\x60\x60\x60"), { a: 1 }));
test("passage selection finds the relevant paragraph", () => {
  const filler = Array.from({ length: 20 }, (_, i) => "Paragraph " + i + " talks about ordinary weather and local farming life.");
  filler[13] = "The lighthouse keeper was responsible for the Fresnel lens every night.";
  assert.ok(selectPassages(filler.join("\n"), "Fresnel lens lighthouse", 3).some((p) => p.includes("Fresnel")));
});
test("private addresses are refused", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "::1", "::ffff:192.168.0.1"]) assert.ok(isPrivateIp(ip), ip);
  assert.ok(!isPrivateIp("8.8.8.8"));
  await assert.rejects(fetchPage("http://127.0.0.1/"));
});

test("pipeline keeps supported claims, rewrites partial ones and blocks the rest", () => {
  const d = job();
  const r = spawnSync(process.execPath, [worker, d], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr + JSON.stringify(events(d).slice(-1)));
  const res = result(d);
  assert.deepEqual(res.claims.map((c: any) => c.verdict), ["supported", "rewritten", "blocked", "blocked", "blocked"]);
  assert.ok(!res.answer.includes("John Smith") && res.answer.includes("Dana Whitfield"));
});

for (const at of ["retrieve-2", "verify", "reverify"]) {
  test("SIGKILL during " + at + " resumes without repeating finished steps", async () => {
    const d = job();
    const child = spawn(process.execPath, [worker, d], { env: { ...env, CITEHOLD_HOLD_BEFORE: at } });
    const closed = new Promise((r) => child.on("exit", r));
    const t0 = Date.now();
    while (!events(d).some((e) => e.type === "start" && e.step === at)) {
      if (Date.now() - t0 > 20000 || child.exitCode !== null) throw new Error("worker never reached " + at + JSON.stringify(events(d).slice(-1)));
      await new Promise((r) => setTimeout(r, 50));
    }
    child.kill("SIGKILL"); await closed;
    const before = events(d).filter((e) => e.type === "done").map((e) => e.step);
    const r = spawnSync(process.execPath, [worker, d], { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr + JSON.stringify(events(d).slice(-1)));
    const ev = events(d);
    assert.deepEqual(ev.filter((e) => e.type === "replayed").map((e) => e.step), before);
    const done = ev.filter((e) => e.type === "done").map((e) => e.step);
    assert.equal(new Set(done).size, done.length);
    assert.equal(result(d).claims[0].verdict, "supported");
    assert.equal(result(d).sources.length, 1);
  });
}

test("a failed step can be retried on resume", async () => {
  const { runPipeline } = await import("../engine/pipeline.ts");
  const { makeCrew } = await import("../engine/agents.ts");
  const { fakeModel, fakeTools } = await import("./fakes.ts");
  const d = job(); const j = { id: "t2", question: "Tell me about the Example Bridge" };
  let calls = 0;
  const flaky = makeCrew((role, input) => { if (role === "verifier") throw new Error("boom"); calls++; return fakeModel(role, input); });
  await assert.rejects(runPipeline(j, d, flaky, fakeTools));
  assert.equal(calls, 2);
  const seen: string[] = [];
  const res = await runPipeline(j, d, makeCrew((role, input) => { seen.push(role); return fakeModel(role, input); }), fakeTools);
  assert.deepEqual(seen, ["verifier", "verifier"]);
  assert.equal(res.status, "answered");
});

test("closest real sentence is found for a paraphrased quote", async () => {
  const { closestSentence } = await import("../engine/text.ts");
  const s = ["The Example Bridge opened in 1937. Its main span is 1,280 metres long and crosses the river."];
  assert.match(closestSentence("The main span of the bridge is 1,280 metres long", s)!, /1,280/);
  assert.equal(closestSentence("The bridge cost 90 million dollars", s), null);
});

test("absence statements are recognised", async () => {
  const { isAbsenceClaim } = await import("../engine/text.ts");
  assert.ok(isAbsenceClaim("The provided sources do not contain information about X."));
  assert.ok(isAbsenceClaim("There is no mention of an X lighthouse."));
  assert.ok(!isAbsenceClaim("The bridge has no toll and opened in 1950."));
});

test("an unresolved draft triggers a second-hop search and is marked partial if still open", async () => {
  const { runPipeline } = await import("../engine/pipeline.ts");
  const { makeCrew } = await import("../engine/agents.ts");
  const { fakeModel, fakeTools } = await import("./fakes.ts");
  const second = { kind: "wikipedia", title: "Dana Whitfield", url: "https://example.org/dana", text: "Dana Whitfield was an engineer born in Dayton, Ohio, who designed many suspension bridges." };
  const tools = { ...fakeTools, search: async (_k: string, q: string) => (q === "Dana Whitfield" ? [second] : [DOC2]) };
  const crew = (final: boolean) => makeCrew((role, input) => {
    if (role === "researcher") {
      const claims = [{ text: "The Example Bridge opened to traffic in 1937.", source: "S1" }, { text: "The Example Bridge was designed by Dana Whitfield.", source: "S1" }];
      if (!input.includes("final pass")) return { claims, gaps: ["birthplace"], followup: ["Dana Whitfield"], resolved: false };
      return final ? { claims: [...claims, { text: "Dana Whitfield was born in Dayton, Ohio.", source: "S2" }], gaps: [], followup: [], resolved: true } : { claims, gaps: ["birthplace"], followup: [], resolved: false };
    }
    if (role === "verifier") return { verdicts: [
      { id: "C1", verdict: "supported", source: "S1", quote: "opened to traffic in 1937" },
      { id: "C2", verdict: "supported", source: "S1", quote: "designed by the engineer Dana Whitfield" },
      { id: "C3", verdict: "supported", source: "S2", quote: "born in Dayton, Ohio" }] };
    return fakeModel(role, input);
  });
  const j = { id: "t3", question: "Where was the designer of the Example Bridge born?" };
  const ok = await runPipeline(j, job(), crew(true), tools);
  assert.equal(ok.status, "answered");
  assert.match(ok.answer, /Dayton/);
  const open = await runPipeline(j, job(), crew(false), tools);
  assert.equal(open.status, "partial");
});

test("background numbers from elsewhere in the same source need a second check", async () => {
  const { runPipeline } = await import("../engine/pipeline.ts");
  const { makeCrew } = await import("../engine/agents.ts");
  const { fakeModel, fakeTools } = await import("./fakes.ts");
  const crew = (ok: boolean) => makeCrew((role, input) => {
    if (role === "researcher") return { claims: [{ text: "The Example Bridge, opened in 1937, was designed by Dana Whitfield.", source: "S1" }], gaps: [], followup: [] };
    if (role === "verifier") return { verdicts: [{ id: "C1", verdict: input.includes("for context") && !ok ? "unsupported" : "supported", source: "S1", quote: "designed by the engineer Dana Whitfield" }] };
    return fakeModel(role, input);
  });
  const j = { id: "t4", question: "Who designed the Example Bridge?" };
  const yes = await runPipeline(j, job(), crew(true), fakeTools);
  assert.equal(yes.claims[0].verdict, "supported");
  assert.match(yes.claims[0].context[0], /1937/);
  const no = await runPipeline(j, job(), crew(false), fakeTools);
  assert.equal(no.claims[0].verdict, "blocked");
});
