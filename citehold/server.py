"""FastAPI server for the CiteHold web UI."""
import json
import os
import threading
import time
from collections import deque

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

from .supervisor import ROOT, Supervisor, load_env
from .tracing import cloud_enabled

load_env()
app = FastAPI(title="CiteHold")
sup = Supervisor()
RESULTS = ROOT / "results"
MAX_ACTIVE = int(os.environ.get("CITEHOLD_MAX_ACTIVE", 2))
HOURLY = int(os.environ.get("CITEHOLD_RUNS_PER_HOUR", 30))
DAILY = int(os.environ.get("CITEHOLD_RUNS_PER_DAY", 100))
PUBLIC = os.environ.get("CITEHOLD_PUBLIC") == "1"
recent = deque()
gate = threading.Lock()


def has_key():
    return bool(os.environ.get("GEMINI_API_KEY") or os.environ.get("CITEHOLD_MODEL") or os.environ.get("CITEHOLD_FAKE"))


class Ask(BaseModel):
    question: str = Field(min_length=8, max_length=600)
    urls: list[str] = Field(default_factory=list, max_length=3)
    api_key: str | None = Field(default=None, max_length=200)
    stop_midway: bool = False


class Resume(BaseModel):
    api_key: str | None = Field(default=None, max_length=200)


def admit(api_key, charge=True):
    if not (api_key or "").strip() and not has_key():
        raise HTTPException(400, "This server has no model key. Add your own Gemini API key under Options.")
    if len(sup.procs) >= MAX_ACTIVE:
        raise HTTPException(429, "The server is busy with other runs. Try again in a minute.")
    if charge and not (api_key or "").strip():
        now = time.time()
        while recent and now - recent[0] > 86400:
            recent.popleft()
        if len(recent) >= DAILY or sum(now - t < 3600 for t in recent) >= HOURLY:
            raise HTTPException(429, "The shared demo quota is used up. Add your own Gemini API key under Options, or open a sample run.")


def launch(rid, api_key, stop_at=None):
    sup.start(rid, api_key=(api_key or "").strip() or None, stop_at=stop_at)


@app.get("/")
def index():
    return FileResponse(ROOT / "web" / "index.html")


@app.get("/healthz")
def health():
    return {"ok": True}


@app.get("/api/config")
def config():
    samples = []
    for f in sorted((RESULTS / "samples").glob("*.json")):
        v = json.loads(f.read_text())
        samples.append({"id": v["job"]["id"], "question": v["job"]["question"], "label": v.get("label", "")})
    return {"has_key": has_key(), "cloud_tracing": cloud_enabled(), "samples": samples,
            "model": os.environ.get("CITEHOLD_MODEL", "google:gemini-3.5-flash-lite")}


@app.get("/api/benchmark")
def benchmark():
    f = RESULTS / "summary.json"
    if not f.exists():
        raise HTTPException(404, "No benchmark results yet.")
    return json.loads(f.read_text())


@app.get("/api/runs")
def runs():
    return [] if PUBLIC else sup.list()


@app.post("/api/runs")
def create(body: Ask):
    urls = [u.strip() for u in body.urls if u.strip()]
    if any(not u.startswith(("http://", "https://")) or len(u) > 500 for u in urls):
        raise HTTPException(400, "Source URLs must start with http:// or https://")
    with gate:
        admit(body.api_key)
        rid = sup.create(body.question.strip(), urls)
        if not (body.api_key or "").strip():
            recent.append(time.time())
        launch(rid, body.api_key, "verify" if body.stop_midway else None)
    return {"id": rid}


def _sample(rid):
    f = RESULTS / "samples" / f"{rid}.json"
    return json.loads(f.read_text()) if rid.isalnum() and f.exists() else None


@app.get("/api/runs/{rid}")
def get_run(rid: str):
    s = _sample(rid)
    if s:
        return {**s, "sample": True}
    try:
        return sup.view(rid)
    except KeyError:
        raise HTTPException(404, "Run not found. The server may have restarted and cleared its storage.")


@app.post("/api/runs/{rid}/stop")
def stop(rid: str):
    if not sup.kill(rid):
        raise HTTPException(409, "This run is not active.")
    return {"ok": True}


@app.post("/api/runs/{rid}/resume")
def resume(rid: str, body: Resume):
    try:
        st = sup.state(rid)
    except KeyError:
        raise HTTPException(404, "Run not found.")
    if st["status"] in ("done", "running"):
        raise HTTPException(409, "This run cannot be resumed now.")
    if st["attempts"] >= 8:
        raise HTTPException(429, "Too many attempts for this run.")
    with gate:
        admit(body.api_key, charge=False)
        launch(rid, body.api_key)
    return {"ok": True}

@app.get("/api/runs/{rid}/trace")
def export_trace(rid: str):
    """Download a run's traceAI spans as JSON."""
    v = get_run(rid)
    return JSONResponse({"run": rid, "question": v["job"]["question"], "spans": v["trace"]},
                        headers={"Content-Disposition": f'attachment; filename="citehold-trace-{rid}.json"'})
