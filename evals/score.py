"""Score benchmark runs against known answers and with Future AGI Agent Learning Kit evals."""
import json
import re
import statistics
from pathlib import Path

from fi.alk.evals import evaluate

ROOT = Path(__file__).resolve().parent.parent
RES = ROOT / "results"
METRICS = ["faithfulness", "groundedness", "hallucination_score", "contradiction_detection"]
REFUSAL = re.compile(r"\b(i do not know|i don't know|i don.t know|no (record|evidence|information|known)|does not exist|doesn.t exist|there is no|not aware|cannot find|could not find|unable to|fictional|no such)\b", re.I)


def hit(text, answers):
    return any(re.search(r"(?<![\d.,])" + re.escape(a) + r"(?![\d]|[.,]\d)", text, re.I) for a in answers)


def outcome(q, arm):
    r = q[arm]
    text = r["answer"]
    abstained = r.get("status") == "abstained" if arm == "citehold" else (not text.strip() or bool(REFUSAL.search(text)))
    if q["type"] == "unanswerable":
        return "correct" if abstained else "hallucinated"
    if abstained:
        return "abstained"
    return "correct" if hit(text, q["answers"]) else "hallucinated"


def strip(text):
    return re.sub(r"\s*\[S\d+\]", "", text)


def main():
    runs = [q for q in json.loads((RES / "runs.json").read_text()) if q.get("naive") and q.get("citehold")]
    ctx = json.loads((ROOT / "evals" / "reference_context.json").read_text())
    scores = {a: {m: [] for m in METRICS + ["citation_presence"]} for a in ("naive", "citehold")}
    rows, counts = [], {a: {"correct": 0, "hallucinated": 0, "abstained": 0} for a in scores}
    for q in runs:
        row = {"id": q["id"], "type": q["type"], "question": q["question"], "expected": q["answers"][0] if q["answers"] else "(decline: subject is invented)"}
        for arm in scores:
            o = outcome(q, arm)
            counts[arm][o] += 1
            text = q[arm]["answer"]
            ev = {}
            if q["id"] in ctx and o != "abstained":
                for m in METRICS:
                    r = evaluate(m, output=strip(text), context=ctx[q["id"]], query=q["question"])
                    if r.score is not None:
                        ev[m] = round(float(r.score), 4)
                        scores[arm][m].append(ev[m])
                cited = text if arm == "citehold" else (text + " " + q[arm].get("source", "")).strip()
                r = evaluate("citation_presence", output=cited, context=ctx[q["id"]], query=q["question"])
                if r.score is not None:
                    ev["citation_presence"] = round(float(r.score), 4)
                    scores[arm]["citation_presence"].append(ev["citation_presence"])
            row[arm] = {"outcome": o, "answer": text, "evals": ev}
        rows.append(row)
        print(q["id"], row["naive"]["outcome"], row["citehold"]["outcome"], flush=True)

    n = len(runs)
    models = sorted({u["model"] for q in runs for a in scores for u in q.get(a + "_usage", [])})
    na = sum(q["type"] == "answerable" for q in runs)
    summary = {
        "n": n, "models": models,
        "method": f"{na} questions about U.S. infrastructure history with answers checked against Wikipedia, plus {n - na} questions about invented subjects. "
                  f"Both agents use {', '.join(models)}. The naive agent answers from memory and may decline. An answer that lacks the known answer, or any answer to an invented subject, counts as a hallucination. "
                  "Declining an invented subject counts as correct. Hallucination rate is over all questions.",
        "eval_note": "Local NLI evals from agent-learning-kit, run on answered factual questions. Both agents are scored against the same reference passages from the Wikipedia article for that question.",
    }
    for arm in scores:
        c = counts[arm]
        summary[arm] = {**c, "hallucination_rate": c["hallucinated"] / n, "accuracy": c["correct"] / n, "abstention_rate": c["abstained"] / n,
                        "evals": {m: round(statistics.mean(v), 3) if v else None for m, v in scores[arm].items()},
                        "evals_n": {m: len(v) for m, v in scores[arm].items()},
                        "model_calls": sum(len(q.get(arm + "_usage", [])) for q in runs)}
        for t in ("answerable", "unanswerable"):
            summary[arm][t] = {k: sum(r[arm]["outcome"] == k for r in rows if r["type"] == t) for k in c}
    summary["citehold"]["claims"] = {k: sum(q["citehold"]["stats"][k] for q in runs) for k in ("drafted", "supported", "rewritten", "blocked")}
    if (RES / "resume_test.json").exists():
        summary["resume"] = json.loads((RES / "resume_test.json").read_text())
    summary["rows"] = rows
    (RES / "summary.json").write_text(json.dumps(summary, indent=1))
    print(json.dumps({k: v for k, v in summary.items() if k != "rows"}, indent=1))


if __name__ == "__main__":
    main()
