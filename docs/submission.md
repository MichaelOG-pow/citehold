# CiteHold submission — Future AGI Hacks

## YouTube

**Title:** CiteHold — a research agent that can't hallucinate | Future AGI Hacks

**Video file:** `/workspace/citehold-demo.mp4` (2:40, 1920×1080, H.264 + AAC)
**Thumbnail:** `/workspace/citehold-demo-thumbnail.png` (1280×720), also in `docs/demo/thumbnail.png`

**Description:**

```
CiteHold is a research crew that checks every claim against its source, and picks up where it left off after a crash. Built solo by Michael J for Future AGI Hacks.

Ask a plain model where the designer of Oregon's Yaquina Bay Bridge was born, and it confidently says Rhinebeck, New York. That's wrong. CiteHold finds the designer, Conde McCullough, and his real birthplace, Redfield, South Dakota, with a word-for-word quote for each step.

How it works: a planner agent on Future AGI Omega splits the question and decides where to look, retrieval tools pull sources, a researcher drafts claims only from those sources, and a separate verifier checks each claim. Plain code then confirms the quote is really in the source and the numbers match. If nothing can be verified, CiteHold says so. Every step is checkpointed in Omega's durable journal, so a killed worker can resume without repeating finished work. Every step is traced with Future AGI traceAI, and answers are scored with the Agent Learning Kit.

Benchmark, 30 hard US questions, same Gemini model for both agents:
• Hallucination rate: 8/30 (27%) naive → 0/30 (0%) CiteHold
• Correct outcome: 13/30 (43%) naive → 28/30 (93%) CiteHold
• Claims delivered with a verified quote: 0/36 naive → 38/38 CiteHold
• Agent Learning Kit faithfulness: 0.41 naive → 0.76 CiteHold
• Resume test: PASS, 8/8 checks

Code: https://github.com/MichaelOG-pow/citehold
Live demo: https://citehold.onrender.com (recorded sample runs, traces and the benchmark are open to everyone)

Chapters
0:00 The problem: a confident wrong answer
0:13 Yaquina Bay Bridge: the naive answer vs CiteHold (recorded run)
0:25 A live question with a false premise (KVLY-TV mast)
0:48 Claim verdicts, quotes and code checks
1:03 An invented subject: CiteHold declines
1:18 Crash test: the worker is killed mid-run
1:41 Resume from checkpoint
1:50 Future AGI traceAI trace
2:04 Benchmark and Agent Learning Kit evals
2:30 Code on GitHub

#FutureAGI #AIagents #Omega
```

## Geek Room submission

**Project name:** CiteHold

**One-line tagline:** A research crew that checks every claim against its source, and picks up where it left off after a crash.

**Track:** Track 01 — Best agent for a real job (Omega)

**Problem area:** Problem 05 — Research and knowledge work

**Problem:**
Ask a language model a specific factual question and it often gives a confident, specific answer that is wrong. On "In which town was the designer of Oregon's Yaquina Bay Bridge born?", Gemini answered "Rhinebeck, New York"; the real answer is Redfield, South Dakota. Analysts, journalists and students then have to re-check every sentence by hand, and if they skip that, the error ships. Long research runs have a second cost: when the process dies halfway, the work is lost and has to be paid for again.

**Solution:**
CiteHold is a durable research crew built on Future AGI Omega. It plans the research, retrieves sources, drafts claims only from those sources, follows up with another search when needed, and verifies every claim with a separate fact-checking agent plus deterministic checks in code. The final answer is built only from claims that survived, and each one comes with a verbatim quote and a link; blocked claims and open gaps are listed too. Every step is checkpointed, so a killed worker can be resumed without repeating finished work. A web UI shows the pipeline, the verified answer, claim verdicts, sources, the traceAI trace and the benchmark.

**How it avoids hallucinating:**
CiteHold never lets one model call have the last word. A planner agent decides what to look up without guessing the answer, and a researcher agent may draft claims only from the retrieved passages, sending anything it cannot support to a list of gaps. An independent verifier agent then judges each claim against its cited source and must return a quote copied from that source. Code, not a model, confirms that the quote really appears in the source, that every number in the claim is backed by the evidence, and that the claim's wording overlaps the source. Partly supported claims can be rewritten, but a rewrite has to pass a second independent check. The final answer is assembled only from claims that survived. When nothing survives, CiteHold says it could not find verifiable evidence, and when the sources answer only part of the question it says so. On a 30-question benchmark of hard US questions, the plain model hallucinated on 8 of 30 and CiteHold on 0 of 30, while correct outcomes rose from 13/30 to 28/30.

**Tech stack:**
- Future AGI Omega (`@future-agi/omega-core`) — planner, researcher and verifier agents, durable execution and checkpoints (TypeScript on Node.js)
- Future AGI traceAI (`fi-instrumentation-otel`) — a span for every agent, retrieval, verifier and guardrail step, shown on the Trace tab and downloadable as JSON
- Future AGI Agent Learning Kit — local NLI evals (faithfulness, groundedness, hallucination score, contradiction detection)
- Google Gemini (3.5 Flash Lite with fallback to 3.1 Flash Lite)
- Python (FastAPI, Uvicorn) supervisor and API server
- TypeScript engine
- Plain HTML, CSS and JavaScript frontend
- Docker on Render

**Links:**
- GitHub repo: https://github.com/MichaelOG-pow/citehold
- Live demo: https://citehold.onrender.com
- Demo video: (add the YouTube link after upload)

**Demo video notes:** Recorded from the app running locally with a Gemini key, since the hosted demo has no key. The Yaquina Bay Bridge example is the recorded sample run (labelled "recorded sample" on screen, and the narration says "This is a recorded run"). The KVLY-TV, Marrowfield Viaduct and Teton Dam crash-test runs are live.
