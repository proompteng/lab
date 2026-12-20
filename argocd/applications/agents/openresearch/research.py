#!/usr/bin/env python3
"""Use the shared project from a lab checkout or the owner's Tailscale machine."""

import argparse
import json
import sys
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener

LOCAL = "https://openresearch.ide-newton.ts.net/mcp"
CLUSTER = "http://openresearch-library.openresearch.svc.cluster.local:8080/mcp"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--cluster",
        action="store_true",
        help="Use the internal library from an authorized pod",
    )
    parser.add_argument(
        "tool", choices=["history", "contribute", "search", "paper", "tools"]
    )
    parser.add_argument(
        "value",
        nargs="?",
        help="Project ID, JSON file (- for stdin), keywords or paper ID",
    )
    parser.add_argument("--query", default="")
    parser.add_argument("--offset", type=int, default=0)
    args = parser.parse_args()
    payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
    if args.tool != "tools":
        if not args.value:
            parser.error("This operation needs a value")
        if args.tool == "contribute":
            values = (
                json.load(sys.stdin)
                if args.value == "-"
                else json.loads(Path(args.value).read_text())
            )
        elif args.tool == "history":
            values = dict(project=args.value, query=args.query, offset=args.offset)
        else:
            values = {"query" if args.tool == "search" else "id": args.value}
        prefix = (
            "research_" if args.tool in ("history", "contribute") else "openresearch_"
        )
        payload.update(
            method="tools/call",
            params={"name": prefix + args.tool, "arguments": values},
        )
    url = CLUSTER if args.cluster else LOCAL
    req = Request(
        url,
        json.dumps(payload).encode(),
        {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        },
    )
    with build_opener(ProxyHandler({})).open(req, timeout=40) as response:
        reply = json.load(response)
    if "error" in reply:
        raise SystemExit(reply["error"]["message"])
    result = reply["result"]
    if args.tool == "tools":
        print(json.dumps(result["tools"], indent=2))
        return
    text = result["content"][0]["text"]
    if result.get("isError"):
        raise SystemExit(text)
    print(
        json.dumps(json.loads(text), indent=2, ensure_ascii=False)
        if args.tool in ("history", "contribute")
        else text
    )


if __name__ == "__main__":
    main()
