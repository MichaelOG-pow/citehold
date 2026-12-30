"""Live crash test: SIGKILL the worker mid-run, start a fresh supervisor, resume, and check the invariants."""
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from citehold.supervisor import Supervisor, load_env  # noqa: E402

QUESTION = "Why did the St. Francis Dam fail in 1928, and what changed in California afterwards?"


def crash_and_resume(data, question, rid, at="verify"):
    sup = Supervisor(data)
    sup.create(question, rid=rid)

    def on_event(e):
        if e["type"] == "start" and e["step"] == at:
            h = sup.procs[rid]
            h["killed"] = True
            h["proc"].kill()

    before = sup.run(rid, on_event=on_event, env_extra={"CITEHOLD_HOLD_BEFORE": at})
    saved = {s["step"]: s["result"] for s in before["steps"] if s["status"] == "done"}
    after = Supervisor(data).run(rid)  # a brand-new supervisor and worker
    steps = {s["step"]: s for s in after["steps"]}
    res = after["result"] or {}
    urls_before = {d["url"] for k, v in saved.items() if k.startswith(("retrieve", "fetch")) for d in v["docs"]}
    ids = {s["id"] for s in res.get("sources", [])}
    checks = {
        "interrupted": before["state"]["status"] == "interrupted" and len(saved) > 0,
        "finished": after["state"]["status"] == "done",
        "all_saved_steps_replayed": all(steps[k]["replayed"] for k in saved),
        "no_step_completed_twice": all(s["executions"] == 1 for s in steps.values()),
        "saved_results_identical": all(steps[k]["result"] == v for k, v in saved.items()),
        "no_sources_lost": urls_before <= {s["url"] for s in res.get("sources", [])},
        "every_citation_resolves": all(c["source"] in ids for c in res.get("claims", []) if c["verdict"] != "blocked"),
    }
    return after, {"question": question, "killed_during": at, "steps_restored": list(saved), "checks": checks, "passed": all(checks.values())}


if __name__ == "__main__":
    load_env()
    data = sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp()
    view, rep = crash_and_resume(data, QUESTION, "sample1")
    rep["detail"] = (f"Worker SIGKILLed during '{rep['killed_during']}' on a live run; {len(rep['steps_restored'])} finished steps were restored by a new process. "
                     f"{sum(rep['checks'].values())}/{len(rep['checks'])} checks passed.")
    print(json.dumps(rep, indent=1))
    (ROOT / "results" / "resume_test.json").write_text(json.dumps(rep, indent=1))
    if view["result"]:
        (ROOT / "results" / "samples").mkdir(exist_ok=True)
        (ROOT / "results" / "samples" / "sample1.json").write_text(json.dumps(view))
