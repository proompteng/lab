#!/usr/bin/env python3
"""Run a single self-contained Python cell on an explicitly selected Colab GPU."""

import argparse
import asyncio
import json
import time
import uuid
from datetime import timedelta
from pathlib import Path


def gpu_specs(data):
    return [
        spec["key"]
        for spec in data["runtimeSpecs"]
        if spec.get("eligible") is True and spec["key"].get("variant") == "VARIANT_GPU"
    ]


async def run_cell(call, spec, code):
    # Lease includes admission and execution time if the local process is lost.
    lease = f"bayn-exp-{int(time.time()) + 1800}-{uuid.uuid4().hex[:16]}"
    await call("list_runtimes", {})
    try:
        created = await call(
            "create_runtime",
            {
                "runtimeId": lease,
                "requestId": str(uuid.uuid4()),
                "runtime": {"runtimeSpec": spec},
            },
        )
        name = created["name"]
        if not name.endswith("-" + lease):
            raise RuntimeError("Colab returned a different lease")
        session = await call("create_session", {"parent": name, "sessionId": "orx"})
        if session["name"] != name + "/sessions/orx":
            raise RuntimeError("Colab returned a different session")
        result = await call(
            "execute_code",
            {
                "session": session["name"],
                "executionId": str(uuid.uuid4()),
                "code": code,
            },
        )
        print(json.dumps(result))
        if result.get("executionError") or result.get("outputTruncated"):
            raise RuntimeError("Colab execution failed or output was truncated")
    finally:
        # A lost create response may still have allocated a runtime. Never touch another experiment.
        def matching(response):
            if response.get("nextPageToken") or response.get("unreachable"):
                raise RuntimeError("Incomplete Colab runtime list")
            return [
                r["name"]
                for r in response.get("runtimes", [])
                if r["name"].endswith("-" + lease)
            ]

        for item in matching(await call("list_runtimes", {})):
            await call("delete_runtime", {"name": item, "allowMissing": True})
        if matching(await call("list_runtimes", {})):
            raise RuntimeError("Colab runtime cleanup unconfirmed")


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(required=True, dest="action")
    sub.add_parser(
        "status",
        help="Read subscription and eligible GPUs without allocating a runtime",
    )
    run = sub.add_parser(
        "run", help="Send a Python file to Colab and consume compute units"
    )
    run.add_argument("--gpu", required=True)
    run.add_argument("--shape", required=True)
    run.add_argument("script", type=Path)
    args = parser.parse_args()
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client

    bridge = StdioServerParameters(command="/usr/local/bin/colab-mcp-bridge")
    async with stdio_client(bridge) as streams, ClientSession(*streams) as session:
        await session.initialize()

        async def call(tool, params):
            reply = await session.call_tool(
                tool, params, read_timeout_seconds=timedelta(seconds=960)
            )
            if reply.isError:
                raise RuntimeError(f"Colab failed to complete {tool}")
            if reply.structuredContent is not None:
                return reply.structuredContent
            return json.loads(reply.content[0].text) if reply.content else {}

        specs = gpu_specs(await call("list_runtime_specs", {}))
        if args.action == "status":
            subscription = await call("get_subscription", {})
            print(json.dumps({"subscription": subscription, "eligibleGPUs": specs}))
            return
        matches = [
            s
            for s in specs
            if s["accelerator"] == args.gpu and s["shape"] == args.shape
        ]
        if len(matches) != 1:
            parser.error("Choose one eligible GPU and shape from orx-colab status")
        code = args.script.read_text()
        if not code.strip() or len(code.encode()) > 180 * 1024:
            parser.error(
                "Use a nonempty self-contained Python script of at most 180 KiB"
            )
        await run_cell(call, matches[0], code)


if __name__ == "__main__":
    asyncio.run(main())
