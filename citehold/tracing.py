"""Future AGI traceAI instrumentation.

The Omega worker reports each step as it happens. The supervisor turns those reports into
traceAI spans, so spans recorded before a worker crash survive with the supervisor.
Spans always go to a local JSONL file. When FI_API_KEY and FI_SECRET_KEY are set they are
also exported to Future AGI Observe.
"""
import json
import os
import threading
from pathlib import Path

from fi_instrumentation import FITracer, register, SimpleSpanProcessor
from fi_instrumentation.fi_types import ProjectType, SpanAttributes
from opentelemetry import trace
from opentelemetry.sdk.trace.export import SpanExporter, SpanExportResult
from opentelemetry.trace import Status, StatusCode

PROJECT = os.environ.get("CITEHOLD_PROJECT", "citehold")
_lock = threading.Lock()


def cloud_enabled() -> bool:
    return bool(os.environ.get("FI_API_KEY") and os.environ.get("FI_SECRET_KEY"))


class JsonlExporter(SpanExporter):
    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)

    def export(self, spans):
        with _lock, self.path.open("a") as f:
            for s in spans:
                f.write(json.dumps({
                    "trace_id": format(s.context.trace_id, "032x"),
                    "span_id": format(s.context.span_id, "016x"),
                    "parent_id": format(s.parent.span_id, "016x") if s.parent else None,
                    "name": s.name,
                    "start_ms": s.start_time / 1e6,
                    "end_ms": s.end_time / 1e6,
                    "status": s.status.status_code.name,
                    "attributes": dict(s.attributes or {}),
                    "project": s.resource.attributes.get("project_name"),
                }) + "\n")
        return SpanExportResult.SUCCESS

    def shutdown(self):
        pass

    def force_flush(self, timeout_millis=30000):
        return True


_providers = {}


def provider_for(path: Path):
    key = str(path)
    if key not in _providers:
        local = JsonlExporter(path)
        if cloud_enabled():
            p = register(project_name=PROJECT, project_type=ProjectType.OBSERVE, verbose=False)
            p.add_span_processor(SimpleSpanProcessor(span_exporter=local))
        else:
            p = register(project_name=PROJECT, project_type=ProjectType.OBSERVE, batch=False, span_exporter=local, verbose=False)
        _providers[key] = p
    return _providers[key]


def flush():
    for p in _providers.values():
        p.force_flush()


def _s(v, n=4000):
    return (v if isinstance(v, str) else json.dumps(v))[:n]


def summarize(step, result):
    if step.startswith(("retrieve", "fetch")):
        return [{"title": d["title"], "url": d["url"]} for d in result.get("docs", [])]
    return result


class RunTrace:
    """One trace per attempt at a job; attempts share a session id."""

    def __init__(self, path: Path, job: dict, attempt: int):
        self.tracer = FITracer(provider_for(path).get_tracer("citehold"))
        self.session = job["id"]
        self.root = self.tracer.start_span("citehold.research" if job.get("mode") != "naive" else "citehold.naive", fi_span_kind="agent")
        self.root.set_attribute(SpanAttributes.SESSION_ID, self.session)
        self.root.set_attribute(SpanAttributes.INPUT_VALUE, job["question"])
        self.root.set_attribute("citehold.attempt", attempt)
        self.ctx = trace.set_span_in_context(self.root)
        self.open = {}

    def _child(self, name, kind, t):
        sp = self.tracer.start_span(name, context=self.ctx, start_time=int(t * 1e6), fi_span_kind=kind.lower())
        sp.set_attribute(SpanAttributes.SESSION_ID, self.session)
        return sp

    def event(self, e):
        typ, step = e["type"], e.get("step")
        if typ == "start":
            self.open[step] = self._child(step, e["kind"], e["t"])
        elif typ == "replayed":
            sp = self._child(step + " (replayed from checkpoint)", "CHAIN", e["t0"])
            sp.set_attribute("citehold.replayed", True)
            sp.end(end_time=int(e["t"] * 1e6))
        elif typ in ("done", "error"):
            sp = self.open.pop(step, None) or self._child(step, e["kind"], e.get("t0", e["t"]))
            if typ == "error":
                sp.set_status(Status(StatusCode.ERROR, e.get("error", "")))
            else:
                sp.set_attribute(SpanAttributes.INPUT_VALUE, _s(e.get("input", "")))
                sp.set_attribute(SpanAttributes.OUTPUT_VALUE, _s(summarize(step, e["result"])))
                u = e.get("meta", {}).get("usage")
                if u:
                    sp.set_attribute(SpanAttributes.GEN_AI_REQUEST_MODEL, u["model"])
                    sp.set_attribute(SpanAttributes.GEN_AI_USAGE_INPUT_TOKENS, u["inputTokens"])
                    sp.set_attribute(SpanAttributes.GEN_AI_USAGE_OUTPUT_TOKENS, u["outputTokens"])
                    sp.set_attribute("citehold.omega_trace_id", u["omegaTraceId"])
                if e["kind"] == "RETRIEVER":
                    sp.set_attribute(SpanAttributes.GEN_AI_RETRIEVAL_QUERY, _s(e.get("input", ""), 500))
                    sp.set_attribute("citehold.documents", len(e["result"].get("docs", [])))
                sp.set_status(Status(StatusCode.OK))
            sp.end(end_time=int(e["t"] * 1e6))

    def close(self, outcome, result=None, error=None):
        for sp in self.open.values():
            sp.set_status(Status(StatusCode.ERROR, outcome))
            sp.set_attribute("citehold.interrupted", True)
            sp.end()
        self.open.clear()
        if result:
            self.root.set_attribute(SpanAttributes.OUTPUT_VALUE, _s(result["answer"]))
            st = result.get("stats")
            if st:
                g = self.tracer.start_span("grounding-gate", context=self.ctx, fi_span_kind="guardrail")
                g.set_attribute(SpanAttributes.SESSION_ID, self.session)
                for k, v in st.items():
                    g.set_attribute("citehold." + k, v)
                    self.root.set_attribute("citehold." + k, v)
                g.set_attribute(SpanAttributes.OUTPUT_VALUE, _s([{"id": c["id"], "verdict": c["verdict"], "reason": c["reason"]} for c in result["claims"]]))
                g.end()
            self.root.set_status(Status(StatusCode.OK))
        else:
            self.root.set_status(Status(StatusCode.ERROR, error or outcome))
        self.root.set_attribute("citehold.outcome", outcome)
        self.root.end()
