"""Run the naive baseline and CiteHold on the same questions. Resumable: finished runs are reused."""
import argparse
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from citehold.supervisor import Supervisor, load_env  # noqa: E402
from citehold.tracing import flush  # noqa: E402


def main():
    load_env()
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=str(ROOT / "data" / "bench-hard"))
    ap.add_argument("--out", default=str(ROOT / "results" / "runs.json"))
    ap.add_argument("--workers", type=int, default=2)
    ap.add_argument("--only", default="")
    ap.add_argument("--arms", default="naive,citehold")
    a = ap.parse_args()
    qs = json.loads((ROOT / "evals" / "benchmark.json").read_text())
    sup = Supervisor(a.data)
    jobs = []
    for q in qs:
        if a.only and q["id"] not in a.only.split(","):
            continue
        if "naive" in a.arms:
            jobs.append(sup.create(q["question"], mode="naive", rid=q["id"] + "-naive"))
        if "citehold" in a.arms:
            jobs.append(sup.create(q["question"], rid=q["id"] + "-citehold", maxClaims=4, maxSubquestions=2))

    def go(rid):
        for i in range(3):
            v = sup.run(rid)
            if v["result"]:
                print(rid, "ok", flush=True)
                return
            print(rid, "failed:", v["state"].get("error"), flush=True)
            time.sleep(20 * (i + 1))

    with ThreadPoolExecutor(a.workers) as ex:
        list(ex.map(go, jobs))
    flush()
    out = []
    for q in qs:
        row = dict(q)
        for m in ("naive", "citehold"):
            try:
                v = sup.view(q["id"] + "-" + m)
            except KeyError:
                continue
            row[m] = v["result"]
            row[m + "_usage"] = [s["meta"]["usage"] for s in v["steps"] if s.get("meta", {}).get("usage")]
            row[m + "_seconds"] = round(sum(s.get("meta", {}).get("ms", 0) for s in v["steps"]) / 1000, 1)
        out.append(row)
    Path(a.out).write_text(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
