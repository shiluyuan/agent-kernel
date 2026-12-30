"""Thin asyncio facade for the Rust Host Run Registry protocol."""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import shutil
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any
from uuid import uuid4

from ._transport import HostError, PathLike

MAX_FRAME = 2 * 1024 * 1024


class RunRegistry:
    def __init__(self, process: asyncio.subprocess.Process):
        self._process = process
        self._pending: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._counter = 0
        self._closed = False
        self._reader = asyncio.create_task(self._read())

    @classmethod
    async def connect(
        cls, *, binary: PathLike | None = None, db: PathLike = ":memory:",
        sha256: str | None = None, max_sessions: int | None = None,
        max_active: int | None = None, idle_ms: int | None = None,
    ) -> RunRegistry:
        command = os.fspath(binary or os.environ.get("AGENT_KERNEL_HOST") or "agent-kernel-host")
        if shutil.which(command) is None and not Path(command).is_file():
            raise HostError("HOST_BINARY_NOT_FOUND")
        if sha256 is not None:
            expected = sha256.lower()
            if len(expected) != 64 or any(char not in "0123456789abcdef" for char in expected):
                raise HostError("HOST_DIGEST_MISMATCH")
            try:
                actual = hashlib.sha256(Path(command).read_bytes()).hexdigest()
            except OSError as exc:
                raise HostError("HOST_DIGEST_MISMATCH") from exc
            if actual != expected:
                raise HostError("HOST_DIGEST_MISMATCH")
        args = [command, "runtime", "--stdio", "--db", os.fspath(db)]
        for flag, value in (("--max-sessions", max_sessions), ("--max-active", max_active), ("--idle-ms", idle_ms)):
            if value is not None:
                args.extend((flag, str(value)))
        process = await asyncio.create_subprocess_exec(
            *args,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        return cls(process)

    async def _read(self) -> None:
        assert self._process.stdout is not None
        try:
            async for line in self._process.stdout:
                if len(line.rstrip(b"\n")) > MAX_FRAME:
                    raise HostError("FRAME_TOO_LARGE")
                frame = json.loads(line)
                if not isinstance(frame, dict) or not isinstance(frame.get("id"), str):
                    continue
                future = self._pending.pop(frame["id"], None)
                if future is None or future.done():
                    continue
                if isinstance(frame.get("error"), dict):
                    future.set_exception(HostError(str(frame["error"].get("code", "HOST_ERROR"))))
                else:
                    future.set_result(frame.get("result", {}))
            error = HostError("DISCONNECTED")
            for future in self._pending.values():
                if not future.done():
                    future.set_exception(error)
            self._pending.clear()
        except Exception as exc:
            error = exc if isinstance(exc, HostError) else HostError("PROTOCOL_ERROR")
            for future in self._pending.values():
                if not future.done():
                    future.set_exception(error)
            self._pending.clear()

    async def request(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        if self._closed or self._process.stdin is None:
            raise HostError("CLIENT_CLOSED")
        self._counter += 1
        request_id = f"py-run:{self._counter}"
        raw = json.dumps({"id": request_id, "method": method, "params": params or {}},
                         ensure_ascii=False, separators=(",", ":")).encode()
        if len(raw) > MAX_FRAME:
            raise HostError("FRAME_TOO_LARGE")
        loop = asyncio.get_running_loop()
        future: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending[request_id] = future
        try:
            self._process.stdin.write(raw + b"\n")
            await self._process.stdin.drain()
            return await future
        except (BrokenPipeError, ConnectionError, asyncio.IncompleteReadError) as exc:
            self._pending.pop(request_id, None)
            raise HostError("DISCONNECTED") from exc

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._process.stdin is not None:
            self._process.stdin.close()
        try:
            await asyncio.wait_for(self._process.wait(), timeout=0.25)
        except asyncio.TimeoutError:
            self._process.terminate()
            try:
                await asyncio.wait_for(self._process.wait(), timeout=2)
            except asyncio.TimeoutError:
                self._process.kill()
            await self._process.wait()
        self._reader.cancel()
        await asyncio.gather(self._reader, return_exceptions=True)

    async def __aenter__(self) -> RunRegistry:
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.close()

    def _call(self, method: str, **params: Any) -> Any:
        return self.request(method, params)

    create_run = lambda self, **params: self._call("run.create", **params)
    spawn_run = lambda self, **params: self._call("run.spawn", **params)
    join_runs = lambda self, **params: self._call("run.join", **params)
    get_run = lambda self, run_id: self._call("run.get", runId=run_id)
    list_runs = lambda self, **params: self._call("run.list", **params)
    admit_run = lambda self, **params: self._call("run.admit", **params)
    start_run = lambda self, **params: self._call("run.start", **params)
    recover_run = lambda self, **params: self._call("run.recover", **params)
    pause_run = lambda self, **params: self._call("run.pause", **params)
    resume_run = lambda self, **params: self._call("run.resume", **params)
    cancel_run = lambda self, **params: self._call("run.cancel", **params)
    close_run = lambda self, **params: self._call("run.close", **params)
    bind_lane = lambda self, **params: self._call("run.bind_lane", **params)
    append_lane_event = lambda self, **params: self._call("run.event.append", **params)
    next_lane_event = lambda self, **params: self._call("run.event.next", **params)
    ack_lane_event = lambda self, **params: self._call("run.event.ack", **params)
    close_lane = lambda self, **params: self._call("run.lane.close", **params)
    create_context_snapshot = lambda self, **params: self._call("context.snapshot.create", **params)
    fork_context_snapshot = lambda self, **params: self._call("context.snapshot.fork", **params)
    merge_context_snapshot = lambda self, **params: self._call("context.snapshot.merge", **params)
    reconcile_context_snapshot = lambda self, **params: self._call("context.snapshot.reconcile", **params)
    acquire_workspace_lease = lambda self, **params: self._call("workspace.lease.acquire", **params)
    release_workspace_lease = lambda self, **params: self._call("workspace.lease.release", **params)


class RegistryRun:
    def __init__(self, registry: RunRegistry, record: dict[str, Any]):
        self.registry, self.record = registry, record
        self.run_id = record["runId"]
        self.lane_id = record["laneId"]
        self.runtime_revision = record["runtimeRevision"]

    async def events(self, after: int = 0) -> AsyncIterator[dict[str, Any]]:
        cursor = after
        while True:
            page = await self.registry.next_lane_event(laneId=self.lane_id, runtimeRevision=self.runtime_revision, after=cursor, limit=100)
            events = page.get("events", [])
            if not events:
                return
            for event in events:
                cursor = int(event["sequence"])
                yield event

    async def events_follow(self, after: int = 0, *, interval: float = 0.25) -> AsyncIterator[dict[str, Any]]:
        """Replay events and poll until the run reaches a terminal state."""
        cursor = after
        while True:
            page = await self.registry.next_lane_event(
                laneId=self.lane_id, runtimeRevision=self.runtime_revision, after=cursor, limit=100
            )
            events = page.get("events", [])
            for event in events:
                cursor = int(event["sequence"])
                yield event
            if events:
                continue
            current = await self.registry.get_run(self.run_id)
            record = current.get("run", current)
            if record.get("state") in {"completed", "failed", "cancelled", "interrupted", "closed"}:
                return
            await asyncio.sleep(max(0.01, interval))

    async def cancel(self) -> Any:
        return await self.registry.cancel_run(runId=self.run_id, runtimeRevision=self.runtime_revision)

    async def pause(self) -> Any:
        return await self.registry.pause_run(runId=self.run_id, runtimeRevision=self.runtime_revision)

    async def resume(self) -> Any:
        return await self.registry.resume_run(runId=self.run_id, runtimeRevision=self.runtime_revision)

    async def recover(self, reason: str | None = None) -> Any:
        params: dict[str, Any] = {"runId": self.run_id, "runtimeRevision": self.runtime_revision}
        if reason is not None:
            params["reason"] = reason
        return await self.registry.recover_run(**params)

    async def spawn(self, **params: Any) -> Any:
        params.setdefault("parentRunId", self.run_id)
        params.setdefault("tenantId", self.record.get("tenantId"))
        params.setdefault("rootRunId", self.record.get("rootRunId", self.run_id))
        return await self.registry.spawn_run(**params)

    async def join(self, strategy: str = "all") -> Any:
        return await self.registry.join_runs(parentRunId=self.run_id, strategy=strategy)

    async def append_event(self, payload: Any) -> Any:
        return await self.registry.append_lane_event(
            laneId=self.lane_id, runtimeRevision=self.runtime_revision, payload=payload
        )

    async def ack(self, sequence: int) -> Any:
        return await self.registry.ack_lane_event(
            laneId=self.lane_id, runtimeRevision=self.runtime_revision, sequence=sequence
        )

    async def close(self) -> Any:
        try:
            await self.registry.cancel_run(runId=self.run_id, runtimeRevision=self.runtime_revision)
        except HostError:
            pass
        try:
            await self.registry.close_run(runId=self.run_id, runtimeRevision=self.runtime_revision)
        except HostError:
            pass
        return await self.registry.close_lane(laneId=self.lane_id, runtimeRevision=self.runtime_revision)


class BotRuntime:
    def __init__(self, registry: RunRegistry):
        self.registry = registry
        self._active: set[RegistryRun] = set()

    @classmethod
    async def load(cls, **options: Any) -> BotRuntime:
        return cls(await RunRegistry.connect(**options))

    async def start(self, **params: Any) -> RegistryRun:
        created = await self.registry.create_run(**params)
        initial = created.get("run", created)
        admitted = await self.registry.admit_run(
            runId=initial["runId"], runtimeRevision=initial["runtimeRevision"]
        )
        started = await self.registry.start_run(
            runId=initial["runId"], runtimeRevision=initial["runtimeRevision"]
        )
        record = started.get("run", admitted.get("run", initial))
        run = RegistryRun(self.registry, record)
        self._active.add(run)
        return run

    async def close(self) -> None:
        await asyncio.gather(*(run.close() for run in tuple(self._active)), return_exceptions=True)
        self._active.clear()
        await self.registry.close()
