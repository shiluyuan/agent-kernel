"""Asyncio bindings to the managed Agent Kernel Host v1."""
from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Any, get_args
from uuid import uuid4

from ._wire import Action, RunHandle, RunStatus, ServiceErrorCode
from ._transport import Connection, Handler, HostError, PathLike
from .run import BotRuntime, RegistryRun, RunRegistry
from .fleet import FleetClient

__all__ = ["Action", "AgentApp", "Builder", "Event", "HostError", "Receipt",
           "Run", "RunStatus", "ServiceErrorCode", "BotRuntime", "RegistryRun",
           "RunRegistry", "FleetClient"]


@dataclass(frozen=True, slots=True)
class Event:
    sequence: int
    type: str
    run_id: str
    data: dict[str, Any]


@dataclass(frozen=True, slots=True)
class Receipt:
    run_id: str
    text: str
    status: RunStatus
    cursor: int


def _cursor(value: Any) -> bool:
    return type(value) is int and 0 <= value <= 2**64 - 1


class Run:
    """A reference to a Host run. Stopping observation never requests cancellation."""

    def __init__(self, connection: Connection, handle: dict[str, Any]):
        self._connection = connection
        if (not isinstance(handle.get("sessionId"), str)
                or not isinstance(handle.get("runId"), str)
                or not handle["runId"] or type(handle.get("created")) is not bool or not _cursor(handle.get("cursor"))):
            raise HostError("PROTOCOL_ERROR")
        self._handle: RunHandle = {
            "sessionId": handle["sessionId"], "runId": handle["runId"],
            "created": handle["created"], "cursor": handle["cursor"],
        }
        self.cursor = self._handle["cursor"]  # Last event delivered to this client, exclusive for resume.

    @property
    def session_id(self) -> str:
        return self._handle["sessionId"]

    @property
    def run_id(self) -> str:
        return self._handle["runId"]

    @property
    def created(self) -> bool:
        return self._handle["created"]

    async def _request(self, method: str, **params: Any) -> dict[str, Any]:
        try:
            return await self._connection.request(method, {"run": self._handle, **params})
        except HostError as exc:
            exc.cursor = self.cursor
            raise

    async def events(self, after: int | None = None) -> AsyncIterator[Event]:
        if after is None:
            after = self._handle["cursor"]
        if not _cursor(after):
            raise ValueError("after must be a non-negative event cursor")
        self.cursor = max(self.cursor, after)
        while True:
            page = await self._request("watch", after=after)
            if (not isinstance(page.get("events"), list) or len(page["events"]) > 64
                    or not _cursor(page.get("cursor")) or page["cursor"] < after
                    or type(page.get("done")) is not bool):
                raise HostError("PROTOCOL_ERROR", cursor=self.cursor)
            for row in page["events"]:
                if (not isinstance(row, dict) or row.get("runId") != self.run_id
                        or row.get("sessionId") != self.session_id or row.get("version") != 1
                        or not isinstance(row.get("data"), dict) or not isinstance(row.get("type"), str)
                        or not _cursor(row.get("sequence")) or not after < row["sequence"] <= page["cursor"]):
                    raise HostError("PROTOCOL_ERROR", cursor=self.cursor)
                seq = row["sequence"]
                event = Event(seq, row["type"], self.run_id, row["data"])
                after = seq
                self.cursor = max(self.cursor, seq)
                yield event
            after = page["cursor"]
            if page["done"]:
                return
            # Long-poll replies are already paced by Rust.
            await asyncio.sleep(0)

    async def result(self) -> Receipt:
        result = await self._request("result")
        if (result.get("runId") != self.run_id or result.get("status") not in get_args(RunStatus)
                or not isinstance(result.get("text"), str) or not _cursor(result.get("cursor"))):
            raise HostError("PROTOCOL_ERROR", cursor=self.cursor)
        return Receipt(self.run_id, result["text"], result["status"], result["cursor"])

    async def control(self, action: Action, *,
                      command_id: str | None = None) -> dict[str, Any]:
        return await self._request("control", action=action,
                                   commandId=command_id if command_id is not None else uuid4().hex)

    async def cancel(self, *, command_id: str | None = None) -> dict[str, Any]:
        """Request cancellation. Await result() to observe the final status."""
        return await self.control({"type": "cancel"}, command_id=command_id)


class AgentApp:
    def __init__(self, connection: Connection):
        self._connection = connection

    @classmethod
    def builder(
        cls, root: PathLike, *, binary: PathLike | None = None, db: PathLike | None = None,
        deployment: PathLike | None = None, sha256: str | None = None,
    ) -> Builder:
        return Builder(root, binary=binary, db=db, deployment=deployment, sha256=sha256)

    @classmethod
    async def load(
        cls, root: PathLike, *, binary: PathLike | None = None, db: PathLike | None = None,
        deployment: PathLike | None = None, sha256: str | None = None,
    ) -> AgentApp:
        return await cls.builder(root, binary=binary, db=db,
                                 deployment=deployment, sha256=sha256).build()

    @property
    def app_digest(self) -> str:
        return self._connection.app_digest

    async def preview(self) -> dict[str, Any]:
        return await self._connection.request("preview", {})

    check = preview

    async def start(self, session_id: str, *, request_id: str, input: str) -> Run:
        handle = await self._connection.request("open", {
            "sessionId": session_id, "requestId": request_id, "input": input,
        })
        if handle.get("sessionId") != session_id or not isinstance(handle.get("runId"), str):
            raise HostError("PROTOCOL_ERROR")
        return Run(self._connection, handle)

    def resume(self, session_id: str, run_id: str) -> Run:
        """Attach by ID for reading/control. Host validates ownership on each call."""
        return Run(self._connection, {"sessionId": session_id, "runId": run_id,
                                      "cursor": 0, "created": False})

    async def quickstart(self, input: str) -> Receipt:
        run = await self.start(uuid4().hex, request_id=uuid4().hex, input=input)
        return await run.result()

    async def close(self) -> None:
        await self._connection.close()

    async def __aenter__(self) -> AgentApp:
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.close()


class Builder:
    def __init__(self, root: PathLike, **options: Any):
        self._root = root
        self._options = options
        self._handlers: dict[tuple[str, str], Handler] = {}

    def _bind(self, kind: str, name: str, handler: Handler) -> Builder:
        if not name or not callable(handler) or (kind, name) in self._handlers:
            raise ValueError("expected a unique handler name and an async callable")
        self._handlers[kind, name] = handler
        return self

    def tool(self, name: str, handler: Handler) -> Builder:
        return self._bind("tool", name, handler)

    def hook(self, name: str, handler: Handler) -> Builder:
        return self._bind("hook", name, handler)

    async def build(self) -> AgentApp:
        return AgentApp(await Connection.connect(self._root, self._handlers, **self._options))
