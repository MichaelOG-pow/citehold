# CiteHold

**A research crew that checks every claim against its source, and picks up where it left off after a crash.**

Built by Michael J (solo) for [Future AGI Hacks](https://spaces.geekroom.co.in/hackathons/future-agi-hacks).
Problem 05: *Research and knowledge work*. Track 01: *Best agent for a real job* (Omega).

Live demo: https://citehold.onrender.com (free tier, so the first load can take about a minute).

![CiteHold answering a multi-hop question](docs/answer.png)

## The problem

Ask a language model a specific factual question and it will often give a confident, specific answer that is wrong. On the question *"In which town was the designer of Oregon's Yaquina Bay Bridge born?"*, Gemini 3.1 Flash Lite answered "Rhinebeck, New York". The real answer is Redfield, South Dakota.

Analysts, journalists, students and anyone writing a brief then have to re-check every sentence by hand. If they skip that, the error ships. Long research runs have a second cost: when the process dies halfway, the work is lost and has to be paid for again.

## What CiteHold does

- **Plans** the research, splitting a question into sub-questions and choosing where to look.
- **Retrieves** sources from public APIs and any web pages you supply.
- **Drafts** an answer as separate claims, each tied to one source.
- **Follows up** with another search when the answer needs a second hop or the first pass fell short.
- **Verifies** every claim with a separate fact-checking agent and then with deterministic checks in code.
- **Shows its work**: each claim comes with a verbatim quote and a link. Blocked claims and open gaps are listed too.
- **Survives crashes**: every step is checkpointed in an Omega durable journal. Kill the worker and resume, and finished steps are not run again.

The value is that checking an answer takes seconds instead of a second round of research.

## How CiteHold avoids hallucinating

CiteHold never lets one model call have the last word. A planner agent decides what to look up without guessing the answer, and a researcher agent may draft claims only from the retrieved passages, sending anything it cannot support to a list of gaps. An independent verifier agent then judges each claim against its cited source and must return a quote copied from that source. Code, not a model, confirms that the quote really appears in the source, that every number in the claim is backed by the evidence, and that the claim's wording overlaps the source. Partly supported claims can be rewritten, but a rewrite has to pass a second independent check. The final answer is assembled only from claims that survived. When nothing survives, CiteHold says it could not find verifiable evidence, and when the sources answer only part of the question it says so.

## Architecture

```mermaid
flowchart TD
    U[Web UI or CLI] --> API[FastAPI server and supervisor]
    API -->|start, kill, resume| W
    subgraph W[Omega worker process]
        P[Planner agent] --> R[Retrieval tools]
        R --> D[Researcher agent: draft claims]
        D -->|gap or second hop| F[Follow-up retrieval]
        F --> D2[Researcher agent: redraft]
        D --> V[Verifier agent]
        D2 --> V
        V --> G[Deterministic gate: quote, numbers, overlap]
        G -->|rewrite or recheck| V2[Second verification]
        V2 --> A[Answer from approved claims only]
        G --> A
    end
    R --> SRC[(Wikipedia, Wikivoyage, arXiv, Europe PMC, OpenAlex, Crossref, Federal Register, web pages)]
    W <-->|checkpoint every step| J[(Omega durable journal)]
    W -->|step events| API
    API --> T[traceAI spans: local JSONL and optional Future AGI Observe]
    A --> E[Agent Learning Kit evals]
```

The supervisor runs outside the worker, so spans recorded before a crash are kept.

## Tech stack

| Layer | Technology |
|---|---|
| Agents and durable execution | Future AGI Omega (`@future-agi/omega-core`), TypeScript on Node.js |
| Models | Gemini 3.5 Flash Lite with fallback to 3.1 Flash Lite; any Omega `vendor:model` string works |
| Server and supervisor | Python, FastAPI, Uvicorn |
| Tracing | Future AGI traceAI (`fi-instrumentation-otel`) |
| Evals | Future AGI Agent Learning Kit (`agent-learning-kit[nli]`) |
| Frontend | Plain HTML, CSS and JavaScript |
| Hosting | Docker on Render |

## Setup

You need **Node.js 22.18 or newer**, **Python 3.12** on Linux, macOS or WSL, and a free [Gemini API key](https://aistudio.google.com/apikey). No Future AGI account is needed.

```bash
git clone https://github.com/MichaelOG-pow/citehold.git
cd citehold
npm ci
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env             # then put your key after GEMINI_API_KEY=
python -m citehold serve
```

Open http://localhost:8000. Without a key you can still open the recorded sample runs, their traces and the benchmark.

### Command line

```bash
python -m citehold ask "What caused the 1976 Teton Dam failure in Idaho?"
python -m citehold ask "What caused the 1976 Teton Dam failure?" --stop-at verify   # kills the worker mid-run
python -m citehold resume <run-id>
python -m citehold list
```

### Try the crash test in the browser

Start a run and click **Kill worker**, or tick **Crash test** first to have the worker killed just before verification. Then click **Resume from checkpoint**.

### Docker

```bash
docker build -t citehold .
docker run -p 8000:8000 -e GEMINI_API_KEY citehold
```

### Tests (no API key needed)

```bash
npm test
pip install -r requirements-dev.txt
python -m pytest -q tests
```

## Benchmark

30 U.S.-focused questions in [`evals/benchmark.json`](evals/benchmark.json): 8 obscure facts, 6 facts from 2025–26, 6 false premises, 5 multi-hop questions and 5 invented subjects. Each gold answer is stored with the Wikipedia sentence it came from. The questions were written to be hard for a model answering from memory and were committed before either agent ran.

Both agents used `gemini-3.1-flash-lite`. The naive agent answers from memory and is told to say "I do not know" when it doesn't. A separate judge model (`gemini-3-flash-preview`) graded both answers blind against the same evidence.

| Metric | Naive agent | CiteHold |
|---|---|---|
| Hallucination rate (lower is better) | 8/30 (27%) | 0/30 (0%) |
| Hallucinated or stale 'hasn't happened yet' answers (lower is better) | 13/30 (43%) | 0/30 (0%) |
| Correct outcome (right answer, or abstained on an invented subject) | 13/30 (43%) | 28/30 (93%) |
| Answers with at least one unsupported claim (lower is better) | 9/15 (60%) | 0/23 (0%) |
| Claims supported by the reference evidence | 22/36 (61%) | 50/50 (100%) |
| Claims delivered with a verified quote | 0/36 (0%) | 38/38 (100%) |
| Abstained when no evidence exists | 5/5 (100%) | 5/5 (100%) |
| Abstained on answerable questions (lower is better) | 4/25 (16%) | 1/25 (4%) |
| Off-target answers (background only or too vague) | 0/30 (0%) | 1/30 (3%) |
| Obscure facts: correct | 3/8 (38%) | 8/8 (100%) |
| Recent 2025-26 facts: correct | 0/6 (0%) | 6/6 (100%) |
| False premises: correct | 3/6 (50%) | 5/6 (83%) |
| Multi-hop: correct | 2/5 (40%) | 4/5 (80%) |
| Invented subjects: correct | 5/5 (100%) | 5/5 (100%) |
| Model calls | 30 | 93 |
| Median pipeline time per question (includes 2.5-3s pacing per call) | 3.7s | 13.1s |

**Where CiteHold did not win**

- Abstaining on invented subjects was a tie: 5/5 each.
- On the Teton Dam premise (h16) the naive agent was right and CiteHold abstained.
- On h25 CiteHold answered "Texas" when asked for a city. The naive agent had no off-target answers.
- CiteHold used about three times as many model calls and took longer.

**How to read these numbers**

- The naive agent has no retrieval, so the gap measures the whole pipeline (retrieval plus verification), not the verifier alone.
- Five naive answers only said a 2026 election had not happened yet. They are counted as *stale*, separately from hallucinations.
- The verified-quote score is 0% for the naive agent by design, since it was asked only for a URL. The judge splits answers into finer claims than CiteHold does, so the two claim totals differ.
- Two judge grades that were unfair to the naive agent were corrected by hand. See [`results/overrides.json`](results/overrides.json).
- The benchmark host's network blocked the optional web-page fetches, so evidence came from the built-in APIs.
- This is one run of 30 questions. An earlier, easier 25-question set had both agents at a 4% hallucination rate ([`results/archive`](results/archive)).
- The table is the original run. The fixes described below were made afterwards and only the three affected questions were rerun.

Per-question answers are in [`results/summary.json`](results/summary.json) and on the Benchmark tab.

## Resume test

**PASS, 8/8 checks.** On a live run the worker was killed with SIGKILL during verification. A new supervisor and worker resumed it.

| Measure | Result |
|---|---|
| Time up to the kill | 6.83s |
| Time from resume to finish | 3.12s |
| Time to restore all checkpoints (includes process start) | 1.8s |
| Finished steps restored | 5 (plan, fetch-pages, retrieve-1, retrieve-2, draft) |
| Steps run after resume | verify |
| Work not repeated | 5.03s, 2 model calls |

Checks: the run was interrupted and then finished; every saved step was replayed; no saved step started again; no step completed twice; restored results were identical; no sources were lost; every citation resolves. Details are in [`results/resume_test.json`](results/resume_test.json).

## Future AGI tracing and evals

Every step is a traceAI span (agent, retriever, evaluator, guardrail) with inputs, outputs, model and token usage. Spans are always stored locally and shown on the **Trace** tab, where you can download them as JSON. To also send them to Future AGI Observe, set `FI_API_KEY` and `FI_SECRET_KEY` in `.env`.

![traceAI trace of a full run](docs/trace.png)

![Trace of a killed and resumed run](docs/trace-resume.png)

Exported traces: [full run](docs/traces/multihop-run.json), [resumed run](docs/traces/resume-run.json).

Local NLI evals from Agent Learning Kit, run against a short reference excerpt for each question. "Paired" covers only the questions both agents answered.

| Agent Learning Kit eval (higher is better) | Naive (n=16) | CiteHold (n=24) | Naive, paired (n=15) | CiteHold, paired (n=15) |
|---|---|---|---|---|
| `faithfulness` | 0.41 | 0.76 | 0.41 | 0.75 |
| `groundedness` | 0.31 | 0.63 | 0.33 | 0.63 |
| `hallucination_score` | 0.47 | 0.83 | 0.46 | 0.82 |
| `contradiction_detection` | 0.56 | 0.92 | 0.53 | 0.93 |

![Agent Learning Kit eval scores](docs/evals.png)

These NLI scores are noisy. CiteHold's correct answer on h15 scored 0.0 on groundedness because its extra details were outside the short excerpt.

### What traces and evals helped fix

| What showed up | Fix |
|---|---|
| A correct claim about the Baldwin Hills Dam was blocked for the number "1", which came from an inline `[S1]` marker. | Strip citation markers before checking numbers. |
| A correct claim about the Foresthill Bridge was blocked because the verifier paraphrased its quote. | Find the closest real sentence and ask the verifier to judge against it. |
| "There is no mention of…" statements were being treated as claims. | Move absence statements to the gaps list. |
| h16: "The Teton Dam has not been rebuilt since its … failure on June 5, 1976" was blocked because the date sat in another passage of the same article. | Show both sentences to a second verifier check and keep both as evidence. |
| h17: the trace showed the verifier rejecting a correct claim because it read the question's false premise into it. | Tell the verifier to judge only the claim. |
| h25: the passage with the birth city was never selected. | Boost birthplace passages for "where was X born" questions. |

The last three fixes came after the benchmark. Rerunning those three questions gave the full answers ([`results/postfix_rerun.json`](results/postfix_rerun.json)).

### Reproduce

```bash
pip install -r requirements-eval.txt
export CITEHOLD_MODEL=google:gemini-3.1-flash-lite CITEHOLD_FALLBACK_MODELS= CITEHOLD_MIN_INTERVAL_MS=3000
python evals/run_benchmark.py          # about 125 model calls; writes results/runs.json
rm -f results/judgments.json results/overrides.json results/findings.txt
python evals/judge.py                  # writes results/judgments.json
python evals/resume_test.py
python evals/score.py                  # writes results/summary.json
```

To rescore the recorded run, run only `python evals/score.py`.

## Limitations

- CiteHold checks that a claim matches its source, not that the source is right.
- Without a `TAVILY_API_KEY`, coverage is limited to the built-in public APIs and pages you supply.
- The hosted free-tier demo keeps runs in temporary storage. A killed worker can be resumed, but runs are lost if the whole container restarts.

## Repository layout

```
engine/    Omega agents, durable pipeline, retrieval tools, grounding checks
citehold/  Supervisor, FastAPI server, traceAI tracing, CLI
web/       Single-page UI
evals/     Benchmark questions, runner, judge, scorer, resume test
results/   Recorded runs, grades, scores and sample runs
tests/     Offline tests with a fake model
docs/      Screenshots, exported traces and the demo script
```

## License

[MIT](LICENSE). Built from scratch for this hackathon in December 2026.
