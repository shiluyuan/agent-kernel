"""Offline hello example. Set AGENT_KERNEL_HOST to an installed Host binary."""
import asyncio
from pathlib import Path

from agent_kernel import AgentApp


async def main() -> None:
    async with await AgentApp.load(Path(__file__).parents[1] / "apps/hello") as app:
        answer = await app.quickstart("概括这份材料")
        print(answer.text)


if __name__ == "__main__":
    asyncio.run(main())
