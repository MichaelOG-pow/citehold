// Worker process: runs or resumes one job directory. Safe to SIGKILL at any point.
import { readFileSync, appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { makeCrew } from "./agents.ts";
import { runPipeline } from "./pipeline.ts";
import * as live from "./sources.ts";

const dir = process.argv[2];
const job = JSON.parse(readFileSync(join(dir, "job.json"), "utf8"));
let crew, tools: any = live;
if (process.env.CITEHOLD_FAKE === "1") {
  const f = await import("../tests/fakes.ts");
  crew = makeCrew(f.fakeModel); tools = f.fakeTools;
} else crew = makeCrew();
// Exit if the supervising process disappears, so two workers never drive one job.
const parent = Number(process.env.CITEHOLD_PARENT || 0);
if (parent) setInterval(() => { try { process.kill(parent, 0); } catch { process.exit(3); } }, 1000).unref();
try {
  if (!existsSync(join(dir, "result.json"))) await runPipeline(job, dir, crew, tools, { holdBefore: process.env.CITEHOLD_HOLD_BEFORE });
  process.exit(0);
} catch (e: any) {
  let msg = String(e?.message ?? e);
  for (const k of ["GEMINI_API_KEY", "TAVILY_API_KEY", "OPENALEX_API_KEY"]) if (process.env[k]) msg = msg.split(process.env[k]!).join("[redacted]");
  appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ t: Date.now(), pid: process.pid, type: "failed", error: msg.slice(0, 600) }) + "\n");
  process.exit(1);
}
