"""Command line: python -m citehold ask "question" | resume ID | list | serve"""
import argparse
import os
import sys

from .supervisor import Supervisor, load_env


def show(e):
    t = e["type"]
    if t == "start":
        print(f"  ... {e['step']}", flush=True)
    elif t == "done":
        print(f"  ok  {e['step']} ({e.get('meta', {}).get('ms', 0)} ms)", flush=True)
    elif t == "replayed":
        print(f"  ==  {e['step']} restored from checkpoint", flush=True)


def drive(sup, rid, stop_at=None):
    from .tracing import flush

    def on_event(e):
        show(e)
        if stop_at and e["type"] == "start" and e["step"] == stop_at:
            print(f"  !!  killing worker during {stop_at}", flush=True)
            h = sup.procs[rid]
            h["killed"] = True
            h["proc"].kill()

    print(f"run {rid}")
    t = sup.start(rid, on_event=on_event, env_extra={"CITEHOLD_HOLD_BEFORE": stop_at} if stop_at else None)
    try:
        while t and t.is_alive():
            t.join(0.2)
    except KeyboardInterrupt:
        sup.kill(rid)
    flush()
    v = sup.view(rid)
    r = v["result"]
    if not r:
        print(f"\n{v['state']['status']}: {v['state'].get('error') or ''}\nResume with: python -m citehold resume {rid}")
        return 2
    print("\n" + r["answer"] + "\n")
    for c in r.get("claims", []):
        print(f"[{c['verdict'].upper()}] {c['final'] or c['text']} ({c['source']})")
        if c["quote"]:
            print(f'    "{c["quote"]}"')
        for x in c.get("context", []):
            print(f'    also: "{x}"')
        if c["verdict"] != "supported":
            print(f"    why: {c['reason']}")
    for g in r.get("gaps", []):
        print(f"[GAP] {g}")
    used = {c["source"] for c in r.get("claims", []) if c["verdict"] != "blocked"}
    for s in r.get("sources", []):
        if s["id"] in used:
            print(f"{s['id']}: {s['title']} - {s['url']}")
    return 0


def main():
    load_env()
    ap = argparse.ArgumentParser(prog="citehold")
    sub = ap.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("ask")
    a.add_argument("question")
    a.add_argument("--url", action="append", default=[])
    a.add_argument("--stop-at", help="kill the worker when this step starts, e.g. verify")
    r = sub.add_parser("resume")
    r.add_argument("id")
    sub.add_parser("list")
    s = sub.add_parser("serve")
    s.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8000)))
    s.add_argument("--host", default="0.0.0.0")
    args = ap.parse_args()
    if args.cmd == "serve":
        import uvicorn
        uvicorn.run("citehold.server:app", host=args.host, port=args.port)
        return 0
    sup = Supervisor()
    if args.cmd == "ask":
        return drive(sup, sup.create(args.question, args.url), args.stop_at)
    if args.cmd == "resume":
        return drive(sup, args.id)
    for j in sup.list():
        print(j["id"], j["status"], j["question"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
