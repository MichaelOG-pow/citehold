"""Score benchmark runs from the judge's grades, re-check quotes, and run Future AGI Agent Learning Kit evals."""
import json
import re
import statistics
import unicodedata
from pathlib import Path

from fi.alk.evals import evaluate

ROOT = Path(__file__).resolve().parent.parent
RES = ROOT / "results"
ARMS = ("naive", "citehold")
METRICS = ["faithfulness", "groundedness", "hallucination_score", "contradiction_detection"]
OUTCOMES = ("correct", "hallucinated", "abstained", "off_target", "stale")
TYPES = {"obscure": "Obscure facts", "recent": "Recent 2025-26 facts", "false_premise": "False premises", "multihop": "Multi-hop", "invented": "Invented subjects"}


def strip(text):
    return re.sub(r"\s*\[S\d+\]", "", text)


def norm(s):
    s = unicodedata.normalize("NFKC", s)
    s = re.sub("[\u2018\u2019\u201b\u2032]", "'", s)
    s = re.sub("[\u201c\u201d\u201f\u2033]", '"', s)
    s = re.sub("[\u2010-\u2015\u2212]", "-", s)
    s = re.sub("[\u00a0\u2000-\u200b\u202f]", " ", s)
    return re.sub(r"\s+", " ", s).strip().lower()


def quote_backed(r):
    """(claims delivered with a quote found in the cited source, claims delivered)."""
    src = {s["id"]: " ".join(norm(p) for p in s["passages"]) for s in r["sources"]}
    kept = [c for c in r["claims"] if c["verdict"] != "blocked"]
    return sum(1 for c in kept if c["quote"] and norm(c["quote"]) in src.get(c["source"], "")), len(kept)


def frac(a, b):
    return a / b if b else 0.0


def show(a, b):
    return f"{a}/{b} ({100 * frac(a, b):.0f}%)"


def main():
    runs = [q for q in json.loads((RES / "runs.json").read_text()) if q.get("naive") and q.get("citehold")]
    judged = json.loads((RES / "judgments.json").read_text())
    ctx = json.loads((ROOT / "evals" / "reference_context.json").read_text())
    ov = RES / "overrides.json"
    overrides = json.loads(ov.read_text())["items"] if ov.exists() else []
    for o in overrides:
        j = judged[o["id"]][o["arm"]]
        if "outcome" in o:
            j["outcome"] = o["outcome"]
        for cl in j["claims"]:
            if cl["text"] == o.get("supported_claim"):
                cl["supported"] = True
    rows = []
    for q in runs:
        row = {"id": q["id"], "type": q["type"], "question": q["question"], "expected": q["gold"]}
        for arm in ARMS:
            j = judged[q["id"]][arm]
            o = j["outcome"]
            assert o in OUTCOMES, (q["id"], o)
            if q["type"] == "invented" and o == "correct":
                o = "abstained"
            text = q[arm]["answer"]
            ev = {}
            if q["id"] in ctx and o not in ("abstained", "stale"):
                clean = strip(text).replace("I could not fully answer this from the retrieved sources. What I could verify: ", "")
                for m in METRICS:
                    r = evaluate(m, output=clean, context=ctx[q["id"]], query=q["question"])
                    if r.score is not None:
                        ev[m] = round(float(r.score), 4)
            row[arm] = {"outcome": o, "answer": text, "evals": ev, "claims": j["claims"], "note": j.get("note", "")}
        rows.append(row)

    n = len(runs)
    models = sorted({u["model"] for q in runs for a in ARMS for u in q.get(a + "_usage", [])})
    judges = sorted({judged[q["id"]]["judge"] for q in runs})
    by_type = {t: sum(q["type"] == t for q in runs) for t in TYPES}
    mix = ", ".join(f"{c} {TYPES[t].lower()}" for t, c in by_type.items())
    summary = {
        "n": n, "models": models, "judges": judges,
        "method": (f"{n} U.S.-focused questions chosen to be hard for a model answering from memory: {mix}. The set was fixed before either agent ran, and gold answers come from Wikipedia. "
                  f"Both agents use {', '.join(models)}. The naive agent answers from memory and is told it may say it does not know. "
                  f"A separate judge ({', '.join(judges)}) graded both answers blind against the same evidence (gold articles plus Wikipedia pages either agent cited). "
                  + (f"{len(overrides)} manual corrections to the grades are listed in results/overrides.json. " if overrides else "") +
                  "Answers that only say an event has not happened yet are counted separately as stale. Because the baseline has no retrieval, this measures the whole pipeline, not the verifier alone."),
        "eval_note": "Local NLI evals from agent-learning-kit on answers that were neither abstentions nor stale, scored against the same short reference excerpt (lead sentence plus the gold sentence). "
                     "Each agent is averaged over the answers it gave, so the sets differ. True details outside the excerpt and loose paraphrases can lower these scores.",
    }
    for arm in ARMS:
        rs = [r[arm] for r in rows]
        c = {k: sum(r["outcome"] == k for r in rs) for k in OUTCOMES}
        inv = [r[arm] for r in rows if r["type"] == "invented"]
        real = [r[arm] for r in rows if r["type"] != "invented"]
        good = c["correct"] + sum(r["outcome"] == "abstained" for r in inv)
        with_claims = [r for r in rs if r["claims"]]
        unsup = sum(any(not cl.get("supported") for cl in r["claims"]) for r in with_claims)
        ncl = sum(len(r["claims"]) for r in rs)
        scl = sum(bool(cl.get("supported")) for r in rs for cl in r["claims"])
        if arm == "citehold":
            pairs = [quote_backed(q[arm]) for q in runs]
            qb, qt = sum(p[0] for p in pairs), sum(p[1] for p in pairs)
        else:
            qb, qt = 0, ncl
        evs = {m: [r["evals"][m] for r in rs if m in r["evals"]] for m in METRICS}
        summary[arm] = {
            **c, "good": good,
            "hallucination_rate": frac(c["hallucinated"], n), "accuracy": frac(good, n),
            "answers_with_claims": len(with_claims), "answers_unsupported": unsup, "unsupported_rate": frac(unsup, len(with_claims)),
            "judged_claims": ncl, "supported_claims": scl,
            "quote_backed": qb, "quote_total": qt, "quote_backed_rate": frac(qb, qt),
            "no_evidence_n": len(inv), "no_evidence_abstained": sum(r["outcome"] == "abstained" for r in inv),
            "no_evidence_abstention": frac(sum(r["outcome"] == "abstained" for r in inv), len(inv)),
            "real_n": len(real), "real_abstained": sum(r["outcome"] == "abstained" for r in real),
            "evals": {m: round(statistics.mean(v), 3) if v else None for m, v in evs.items()},
            "evals_n": {m: len(v) for m, v in evs.items()},
            "model_calls": sum(len(q.get(arm + "_usage", [])) for q in runs),
            "median_seconds": round(statistics.median(q.get(arm + "_seconds", 0) for q in runs), 1),
            "by_type": {t: {k: sum(r[arm]["outcome"] == k for r in rows if r["type"] == t) for k in OUTCOMES} for t in TYPES},
        }
    summary["citehold"]["claims"] = {k: sum(q["citehold"]["stats"][k] for q in runs) for k in ("drafted", "supported", "rewritten", "blocked")}
    both = [r for r in rows if r["naive"]["evals"] and r["citehold"]["evals"]]
    summary["paired_evals"] = {"n": len(both), **{a: {m: round(statistics.mean(r[a]["evals"][m] for r in both), 3) if both else None for m in METRICS} for a in ARMS}}

    def line(label, f):
        return [label, f(summary["naive"]), f(summary["citehold"])]

    summary["table"] = [
        line("Hallucination rate (lower is better)", lambda s: show(s["hallucinated"], n)),
        line("Hallucinated or stale 'hasn't happened yet' answers (lower is better)", lambda s: show(s["hallucinated"] + s["stale"], n)),
        line("Correct outcome (right answer, or abstained on an invented subject)", lambda s: show(s["good"], n)),
        line("Answers with at least one unsupported claim (lower is better)", lambda s: show(s["answers_unsupported"], s["answers_with_claims"])),
        line("Claims supported by the reference evidence", lambda s: show(s["supported_claims"], s["judged_claims"])),
        line("Claims delivered with a verified quote", lambda s: show(s["quote_backed"], s["quote_total"])),
        line("Abstained when no evidence exists", lambda s: show(s["no_evidence_abstained"], s["no_evidence_n"])),
        line("Abstained on answerable questions (lower is better)", lambda s: show(s["real_abstained"], s["real_n"])),
        line("Off-target answers (background only or too vague)", lambda s: show(s["off_target"], n)),
        *[line(f"{TYPES[t]}: correct", lambda s, t=t: show(s["by_type"][t]["abstained" if t == "invented" else "correct"], by_type[t])) for t in TYPES],
        line("Model calls", lambda s: str(s["model_calls"])),
        line("Median pipeline time per question (includes 2.5-3s pacing per call)", lambda s: f"{s['median_seconds']}s"),
    ]
    notes = RES / "findings.txt"
    if notes.exists():
        summary["findings"] = notes.read_text().strip()
    if (RES / "resume_test.json").exists():
        summary["resume"] = json.loads((RES / "resume_test.json").read_text())
    summary["rows"] = rows
    (RES / "summary.json").write_text(json.dumps(summary, indent=1))
    for r in summary["table"]:
        print(" | ".join(r))
    print(json.dumps({k: summary[k] for k in ("paired_evals",)}), json.dumps({a: [summary[a]["evals"], summary[a]["evals_n"]] for a in ARMS}), summary["citehold"]["claims"])


if __name__ == "__main__":
    main()
