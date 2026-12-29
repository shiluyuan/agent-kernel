"""Example with synthetic bindings. Requires an authorized deployment."""
import argparse
import asyncio
from pathlib import Path
from uuid import uuid4

from agent_kernel import AgentApp, HostError


async def query_metrics(arguments):
    if arguments.get("metric") == "demo_visits":
        return {"metric": "demo_visits", "count": 42, "source": "synthetic", "ref": "metrics:daily-42"}
    scenario = arguments.get("scenario")
    return {
        "metric": "revenue",
        "baseline": 0 if scenario == "zero" else 100_000,
        "current": None if scenario == "invalid" else 85_000,
        "unit": "CNY",
        "ref": "metrics:revenue-" + str(uuid4()),
    }


async def lookup_definition(arguments):
    if arguments.get("metric") == "demo_visits":
        return {"definition": "Synthetic daily visits for the example only", "ref": "definition:daily-v1"}
    scenario = arguments.get("scenario")
    result = {"metric": "revenue", "unit": "USD" if scenario == "mismatch" else "CNY"}
    if scenario != "missing":
        result["ref"] = "definition:revenue-" + str(uuid4())
    return result


async def confirm_scope(arguments):
    # A real service checks dataset, user and row scope here as well.
    args = arguments.get("arguments", {})
    allowed = args.get("scope") == "aggregate" and args.get("metric") in ("demo_visits", "revenue")
    return {"decision": "allow" if allowed else "deny"}


async def main(args):
    builder = AgentApp.builder(Path(__file__).parents[1] / "apps/gewu",
                               db=args.db, deployment=args.deployment)
    builder.tool("query_metrics", query_metrics)
    builder.tool("lookup_definition", lookup_definition)
    builder.hook("confirm_scope", confirm_scope)
    async with await builder.build() as app:
        print(await app.check())
        if not args.question:
            return
        run = await app.start("demo", request_id=uuid4().hex, input=args.question)
        try:
            async for event in run.events():
                print(event.sequence, event.type)
        except asyncio.CancelledError:
            await run.cancel()
            print((await run.result()).status)
            raise
        except HostError as error:
            print(error.code, run.run_id, error.cursor)
            raise
        print((await run.result()).text)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--deployment", required=True)
    parser.add_argument("--db", required=True)
    parser.add_argument("--question", help="Omit for deployment preflight only")
    asyncio.run(main(parser.parse_args()))
