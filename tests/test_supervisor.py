import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT), str(ROOT / "evals")]
os.environ["CITEHOLD_FAKE"] = "1"

from resume_test import crash_and_resume  # noqa: E402


def test_crash_resume_and_trace():
    with tempfile.TemporaryDirectory() as d:
        view, rep = crash_and_resume(d, "Tell me about the Example Bridge", "t1")
        assert rep["passed"], rep
        names = [s["name"] for s in view["trace"]]
        assert "grounding-gate" in names and any("replayed" in n for n in names)
        assert any(s["attributes"].get("citehold.interrupted") for s in view["trace"])
