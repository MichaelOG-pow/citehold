"""Live crash test: SIGKILL the worker mid-run, start a fresh supervisor, resume, and check the invariants."""
import json
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from citehold.supervisor import Supervisor, load_env, read_jsonl  # noqa: E402

QUESTION = "What caused the 1976 Teton Dam failure in Idaho, and how many people died?"


def crash_and_resume(data, question, rid, at="verify"):
    sup = Supervisor(data)
    sup.create(question, rid=rid)

    def on_event(e):
        if e["type"] == "start" and e["step"] == at:
            h = sup.procs[rid]
            h["killed"] = True
            h["proc"].kill()

    t0 = time.time()
    before = sup.run(rid, on_event=on_event, env_extra={"CITEHOLD_HOLD_BEFORE": at})
    t1 = time.time()
    saved = {s["step"]: s["result"] for s in before["steps"] if s["status"] == "done"}
    saved_ms = sum(s.get("meta", {}).get("ms", 0) for s in before["steps"] if s["status"] == "done")
    after = Supervisor(data).run(rid)  # a brand-new supervisor and worker
    t2 = time.time()
    events = read_jsonl(sup.path(rid) / "events.jsonl")
    first_pid = events[0]["pid"] if events else None
    later = [e for e in events if e["pid"] != first_pid]
    restarted = [e["step"] for e in later if e["type"] == "start" and e["step"] in saved]
    replays = [e["t"] for e in later if e["type"] == "replayed"]
    timing = {
        "before_kill_s": round(t1 - t0, 2),
        "resume_to_finish_s": round(t2 - t1, 2),
        "restore_checkpoints_s": round(max(replays) / 1000 - t1, 2) if replays else None,
        "work_not_repeated_s": round(saved_ms / 1000, 2),
    }
    steps = {s["step"]: s for s in after["steps"]}
    res = after["result"] or {}
    urls_before = {d["url"] for k, v in saved.items() if k.startswith(("retrieve", "fetch")) for d in v["docs"]}
    ids = {s["id"] for s in res.get("sources", [])}
    checks = {
        "interrupted": before["state"]["status"] == "interrupted" and len(saved) > 0,
        "finished": after["state"]["status"] == "done",
        "all_saved_steps_replayed": all(steps[k]["replayed"] for k in saved),
        "no_saved_step_started_again": not restarted,
        "no_step_completed_twice": all(s["executions"] == 1 for s in steps.values()),
        "saved_results_identical": all(steps[k]["result"] == v for k, v in saved.items()),
        "no_sources_lost": urls_before <= {s["url"] for s in res.get("sources", [])},
        "every_citation_resolves": all(c["source"] in ids for c in res.get("claims", []) if c["verdict"] != "blocked"),
    }
    return after, {"question": question, "killed_during": at, "steps_restored": list(saved),
                         "steps_run_after_resume": [e["step"] for e in later if e["type"] == "done"],
                         "model_calls_not_repeated": sum(1 for s in before["steps"] if s.get("meta", {}).get("usage")),
                         "timing": timing, "checks": checks, "passed": all(checks.values())}


if __name__ == "__main__":
    load_env()
    data = sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp()
    view, rep = crash_and_resume(data, sys.argv[2] if len(sys.argv) > 2 else QUESTION, "sample1")
    rep["detail"] = (f"Worker SIGKILLed during '{rep['killed_during']}' on a live run; {len(rep['steps_restored'])} finished steps were restored by a new process. "
                     f"{sum(rep['checks'].values())}/{len(rep['checks'])} checks passed. "
                     f"The run took {rep['timing']['before_kill_s']}s up to the kill and {rep['timing']['resume_to_finish_s']}s from resume to finish; "
                     f"{rep['timing']['work_not_repeated_s']}s of finished work ({rep['model_calls_not_repeated']} model calls) was not repeated.")
    print(json.dumps(rep, indent=1))
    (ROOT / "results" / "resume_test.json").write_text(json.dumps(rep, indent=1))
    if view["result"]:
        (ROOT / "results" / "samples").mkdir(exist_ok=True)
        view["label"] = "killed mid-run, then resumed"
        (ROOT / "results" / "samples" / "sample1.json").write_text(json.dumps(view))
