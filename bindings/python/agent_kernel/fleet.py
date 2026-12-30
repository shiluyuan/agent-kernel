"""Protocol-oriented Fleet client facade.

The scheduler itself stays in Rust. This module intentionally forwards calls
to a trusted Fleet RPC connection supplied by the deployment.
"""
from __future__ import annotations

from typing import Any, Protocol


class Requester(Protocol):
    async def request(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]: ...


class FleetClient:
    def __init__(self, connection: Requester):
        self._connection = connection

    async def create_run(self, **params: Any) -> dict[str, Any]:
        return await self._connection.request("fleet.run.create", params)

    async def spawn_run(self, **params: Any) -> dict[str, Any]:
        return await self._connection.request("fleet.run.spawn", params)

    async def join_run(self, run_id: str, strategy: str = "all") -> dict[str, Any]:
        return await self._connection.request("fleet.run.join", {"parentRunId": run_id, "strategy": strategy})

    async def cancel_run(self, run_id: str, revision: int) -> dict[str, Any]:
        return await self._connection.request("fleet.run.cancel", {"runId": run_id, "revision": revision})

    async def nodes(self) -> dict[str, Any]:
        return await self._connection.request("fleet.nodes", {})

    async def register_node(self, **params: Any) -> dict[str, Any]:
        return await self._connection.request("fleet.register_node", params)

    async def heartbeat(self, **params: Any) -> dict[str, Any]:
        return await self._connection.request("fleet.heartbeat", params)

    async def drain_node(self, node_id: str, *, drain: bool = True) -> dict[str, Any]:
        return await self._connection.request("fleet.drain_node", {"nodeId": node_id, "drain": drain})

    async def quotas(self) -> dict[str, Any]:
        return await self._connection.request("fleet.quotas", {})

    async def queue(self) -> dict[str, Any]:
        return await self._connection.request("fleet.queue", {})

    async def stats(self) -> dict[str, Any]:
        return await self._connection.request("fleet.stats", {})

    async def reconcile(self) -> dict[str, Any]:
        return await self._connection.request("fleet.reconcile", {})
