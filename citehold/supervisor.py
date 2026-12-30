"""Starts, kills and resumes Omega worker processes."""
import json
import os
import re
import subprocess
import threading
import time
import uuid
from pathlib import Path

from .tracing import RunTrace

ROOT = Path(__file__).resolve().parent.parent
WORKER = ROOT / "engine" / "worker.ts"
ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")


def load_env():
    f = ROOT / ".env"
    if f.exists():
        for line in f.read_text().splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1)
                if v.strip():
                    os.environ.setdefault(k.strip(), v.strip().strip("'\""))


def read_jsonl(p: Path):
    out = []
    if p.exists():
        for line in p.read_text().splitlines():
            try:
                out.append(json.loads(line))
            except ValueError:
                pass  # torn final line from a kill
    return out


def write_json(p: Path, data):
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(data))
    tmp.replace(p)


def _alive(pid):
    if not pid:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


class _NoTrace:
    def event(self, e):
        pass

    def close(self, *a):
        pass


class Supervisor:
    def __init__(self, data_dir=None):
        self.dir = Path(data_dir or os.environ.get("CITEHOLD_DATA", ROOT / "data"))
        (self.dir / "runs").mkdir(parents=True, exist_ok=True)
        self.procs = {}
        self.lock = threading.Lock()

    def path(self, rid):
        if not ID_RE.match(rid):
            raise KeyError(rid)
        return self.dir / "runs" / rid

    def create(self, question, urls=None, mode="citehold", rid=None, **extra):
        rid = rid or uuid.uuid4().hex[:12]
        d = self.path(rid)
        d.mkdir(parents=True, exist_ok=True)
        if not (d / "job.json").exists():
            write_json(d / "job.json", {"id": rid, "question": question, "urls": urls or [], "mode": mode, "created": time.time(), **extra})
            write_json(d / "state.json", {"status": "queued", "attempts": 0})
        return rid

    def state(self, rid):
        d = self.path(rid)
        if not (d / "job.json").exists():
            raise KeyError(rid)
        st = json.loads((d / "state.json").read_text())
        if (d / "result.json").exists():
            st["status"] = "done"
        elif st["status"] == "running" and rid not in self.procs and not _alive(st.get("pid")):
            st["status"] = "interrupted"
        return st

    def _set(self, rid, **kw):
        d = self.path(rid)
        st = json.loads((d / "state.json").read_text())
        st.update(kw)
        write_json(d / "state.json", st)
        return st

    def start(self, rid, api_key=None, env_extra=None, on_event=None, stop_at=None):
        with self.lock:
            st = self.state(rid)
            if st["status"] in ("done", "running") or rid in self.procs:
                return None
            d = self.path(rid)
            job = json.loads((d / "job.json").read_text())
            ev = d / "events.jsonl"
            if ev.exists() and ev.stat().st_size and not ev.read_bytes().endswith(b"\n"):
                with ev.open("a") as f:
                    f.write("\n")
            offset = ev.stat().st_size if ev.exists() else 0
            env = {**os.environ, "CITEHOLD_PARENT": str(os.getpid()), **(env_extra or {})}
            if stop_at:
                env["CITEHOLD_HOLD_BEFORE"] = stop_at

                def on_event(e, inner=on_event):
                    if inner:
                        inner(e)
                    if e["type"] == "start" and e["step"] == stop_at:
                        h = self.procs[rid]
                        h["killed"] = True
                        h["proc"].kill()
            if api_key:
                env["GEMINI_API_KEY"] = api_key
            attempt = st["attempts"] + 1
            log = (d / "worker.log").open("a")
            proc = subprocess.Popen(["node", "--max-semi-space-size=8", "--max-old-space-size=256", str(WORKER), str(d)],
                                    cwd=ROOT, env=env, stdout=log, stderr=log)
            log.close()
            self.procs[rid] = {"proc": proc, "killed": False}
            self._set(rid, status="running", attempts=attempt, pid=proc.pid, error=None)
            t = threading.Thread(target=self._watch, args=(rid, job, attempt, offset, on_event), daemon=True)
            self.procs[rid]["thread"] = t
            t.start()
            return t

    def _watch(self, rid, job, attempt, offset, on_event):
        d = self.path(rid)
        h = self.procs[rid]
        try:
            tr = RunTrace(d / "trace.jsonl", job, attempt)
        except Exception as exc:  # tracing must never take a run down
            print("tracing disabled:", exc)
            tr = _NoTrace()
        buf, error = b"", None

        def pump():
            nonlocal offset, buf, error
            ev = d / "events.jsonl"
            if not ev.exists():
                return
            with ev.open("rb") as f:
                f.seek(offset)
                chunk = f.read()
            offset += len(chunk)
            buf += chunk
            *lines, buf = buf.split(b"\n")
            for line in lines:
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                if e["type"] == "failed":
                    error = e["error"]
                try:
                    tr.event(e)
                except Exception as exc:
                    print("trace error:", exc)
                if on_event:
                    on_event(e)

        while h["proc"].poll() is None:
            pump()
            time.sleep(0.1)
        pump()
        res = json.loads((d / "result.json").read_text()) if (d / "result.json").exists() else None
        status = "done" if res else ("interrupted" if h["killed"] or h["proc"].returncode < 0 else "failed")
        if status == "failed" and not error:
            error = "Worker exited unexpectedly: " + (d / "worker.log").read_text()[-300:]
        tr.close(status, res, error)
        with self.lock:
            self._set(rid, status=status, error=error, pid=None)
            self.procs.pop(rid, None)

    def kill(self, rid):
        h = self.procs.get(rid)
        if not h:
            return False
        h["killed"] = True
        h["proc"].kill()
        h["thread"].join(5)
        return True

    def run(self, rid, **kw):
        t = self.start(rid, **kw)
        if t:
            t.join()
        return self.view(rid)

    def view(self, rid):
        d = self.path(rid)
        st = self.state(rid)
        job = json.loads((d / "job.json").read_text())
        steps, order = {}, []
        for e in read_jsonl(d / "events.jsonl"):
            s = e.get("step")
            if not s:
                continue
            if s not in steps:
                order.append(s)
                steps[s] = {"step": s, "kind": e["kind"], "executions": 0, "replayed": False}
            cur = steps[s]
            if e["type"] == "start":
                cur["status"] = "running"
            elif e["type"] == "done":
                cur.update(status="done", result=e["result"], meta=e.get("meta", {}), executions=cur["executions"] + 1)
            elif e["type"] == "replayed":
                cur.update(status="done", result=e["result"], replayed=True)
            elif e["type"] == "error":
                cur.update(status="error", error=e.get("error"))
        for c in steps.values():
            if c.get("status") == "running" and st["status"] != "running":
                c["status"] = "interrupted"
        res = json.loads((d / "result.json").read_text()) if (d / "result.json").exists() else None
        return {"job": job, "state": {k: v for k, v in st.items() if k != "pid"}, "steps": [steps[s] for s in order],
                "result": res, "trace": read_jsonl(d / "trace.jsonl")}

    def list(self, limit=20):
        out = []
        for d in (self.dir / "runs").iterdir():
            try:
                job = json.loads((d / "job.json").read_text())
                out.append({"id": job["id"], "question": job["question"], "created": job["created"], "status": self.state(job["id"])["status"]})
            except (OSError, ValueError, KeyError):
                pass
        return sorted(out, key=lambda x: -x["created"])[:limit]
