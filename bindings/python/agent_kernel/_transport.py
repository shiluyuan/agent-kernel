"""One private stdio connection. Rust owns dispatch, authorization and replay."""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import shutil
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any, get_args

from ._wire import ServiceErrorCode

MAX_FRAME = 2 * 1024 * 1024
Handler = Callable[[dict[str, Any]], Awaitable[Any]]
PathLike = str | os.PathLike[str]


class HostError(Exception):
    """Stable service error code and, for a Run, last delivered event cursor."""

    def __init__(self, code: str, *, cursor: int | None = None):
        self.code = code
        self.cursor = cursor
        super().__init__(code)


def _executable(binary: PathLike | None, sha256: str | None) -> str:
    name = binary or os.environ.get("AGENT_KERNEL_HOST") or "agent-kernel-host"
    resolved = shutil.which(os.fspath(name))
    if not resolved:
        raise HostError("HOST_BINARY_NOT_FOUND")
    path = Path(resolved).resolve(strict=True)
    if sha256 is not None:
        with path.open("rb") as stream:
            checksum = hashlib.file_digest(stream, "sha256").hexdigest()
        if sha256.lower() != checksum:
            raise HostError("HOST_DIGEST_MISMATCH")
    return str(path)


def _encode(frame: dict[str, Any]) -> bytes:
    try:
        raw = json.dumps(frame, separators=(",", ":"), allow_nan=False,
                         ensure_ascii=False).encode("utf-8")
    except (TypeError, ValueError, RecursionError) as exc:
        raise HostError("INVALID_FRAME") from exc
    if len(raw) > MAX_FRAME:
        raise HostError("FRAME_TOO_LARGE")
    return raw + b"\n"


class Connection:
    @classmethod
    async def connect(
        cls, root: PathLike, handlers: dict[tuple[str, str], Handler], *,
        binary: PathLike | None = None, db: PathLike | None = None,
        deployment: PathLike | None = None, sha256: str | None = None,
    ) -> Connection:
        command = await asyncio.to_thread(_executable, binary, sha256)
        args = ["serve", os.path.abspath(root), "--stdio"]
        for flag, path in (("--db", db), ("--deployment", deployment)):
            if path is not None:
                args.extend([flag, ":memory:" if flag == "--db" and os.fspath(path) == ":memory:" else os.path.abspath(path)])
        try:
            child = await asyncio.create_subprocess_exec(
                command, *args, stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                limit=MAX_FRAME + 1,
            )
        except OSError as exc:
            raise HostError("HOST_SPAWN_FAILED") from exc
        connection = cls(child, handlers)
        try:
            async with asyncio.timeout(15):
                result = await connection.request("initialize", {
                    "version": 1,
                    "tools": sorted(name for kind, name in handlers if kind == "tool"),
                    "hooks": sorted(name for kind, name in handlers if kind == "hook"),
                })
            if type(result.get("version")) is not int or result["version"] != 1:
                raise HostError("UNSUPPORTED_VERSION")
            if (not isinstance(result.get("appDigest"), str)
                    or not re.fullmatch("[0-9a-f]{64}", result["appDigest"])
                    or not isinstance(result.get("features"), list)):
                raise HostError("PROTOCOL_ERROR")
            connection.app_digest = result["appDigest"]
            connection.ready = True
            return connection
        except TimeoutError as exc:
            await connection.close()
            raise HostError("INITIALIZATION_TIMEOUT") from exc
        except BaseException:
            await connection.close()
            raise

    def __init__(self, child: asyncio.subprocess.Process,
                 handlers: dict[tuple[str, str], Handler]):
        self.child = child
        self.handlers = handlers.copy()
        self.ready = False
        self.app_digest = ""
        self._pending: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._callbacks: set[asyncio.Task[None]] = set()
        self._invoked: set[str] = set()
        self._write = asyncio.Lock()
        self._next = 0
        self._closed: str | None = None
        self._closing: asyncio.Task[None] | None = None
        self._reader = asyncio.create_task(self._read())

    def _fail(self, reason: str) -> None:
        if self._closed:
            return
        self._closed = reason
        for future in self._pending.values():
            if not future.done():
                future.set_exception(HostError(reason))
        for task in self._callbacks:
            if task is not asyncio.current_task():
                task.cancel()
        if self.child.stdin:
            self.child.stdin.close()

    async def _send(self, data: bytes) -> None:
        async with self._write:
            if self._closed:
                raise HostError(self._closed)
            assert self.child.stdin is not None
            try:
                self.child.stdin.write(data)
                await self.child.stdin.drain()
            except (ConnectionError, OSError):
                self._fail("DISCONNECTED")
                raise HostError("DISCONNECTED") from None

    async def request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        if self._closed:
            raise HostError(self._closed)
        if len(self._pending) >= 256:
            raise HostError("CLIENT_BUSY")
        self._next += 1
        key = f"p:{self._next}"
        data = _encode({"id": key, "method": method, "params": params})
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending[key] = future
        try:
            await self._send(data)
            return await future
        finally:
            self._pending.pop(key, None)
            # A cancelled waiter never resubmits an unconfirmed request.
            if future.done() and not future.cancelled():
                future.exception()

    async def _invoke(self, key: str, params: dict[str, Any]) -> None:
        try:
            handler = self.handlers[(params["kind"], params["name"])]
            result = await handler(params["arguments"])
            data = _encode({"id": key, "result": result})
        except Exception:
            # No handler output, arguments or exception details in diagnostics.
            data = _encode({"id": key, "error": {"code": "CALLBACK_FAILED"}})
        try:
            await self._send(data)
        except HostError:
            self._fail("DISCONNECTED")

    async def _read(self) -> None:
        assert self.child.stdout is not None
        try:
            while line := await self.child.stdout.readline():
                if not line.endswith(b"\n") or len(line) > MAX_FRAME + 1:
                    raise ValueError("invalid framing")
                frame = json.loads(line.decode("utf-8"))
                if not isinstance(frame, dict):
                    raise ValueError("invalid envelope")
                key = frame["id"]
                if not isinstance(key, str) or not key or len(key) > 128:
                    raise ValueError("invalid id")
                if "method" in frame:
                    params = frame.get("params")
                    if (frame["method"] != "invoke" or not self.ready or len(frame) != 3
                            or not re.fullmatch("host:[A-Za-z0-9-]+", key)
                            or not isinstance(params, dict) or len(params) != 3
                            or params.get("kind") not in ("hook", "tool")
                            or not isinstance(params.get("name"), str)
                            or not isinstance(params.get("arguments"), dict)
                            or key in self._invoked or len(self._callbacks) >= 64
                            or len(self._invoked) >= 65536):
                        raise ValueError("invalid reverse request")
                    self._invoked.add(key)
                    # A callback may call preview(). Keep the reader free.
                    task = asyncio.create_task(self._invoke(key, frame["params"]))
                    self._callbacks.add(task)
                    task.add_done_callback(self._callbacks.discard)
                    continue
                future = self._pending.get(key)
                if not future or future.done():
                    continue  # late reply after the caller stopped watching
                if len(frame) != 2 or ("result" in frame) == ("error" in frame):
                    raise ValueError("ambiguous reply")
                if "error" in frame:
                    code = frame["error"]["code"]
                    if code not in get_args(ServiceErrorCode):
                        raise ValueError("invalid code")
                    future.set_exception(HostError(code))
                elif isinstance(frame["result"], dict):
                    future.set_result(frame["result"])
                else:
                    raise ValueError("invalid result")
        except (ValueError, TypeError, KeyError, RecursionError):
            self._fail("PROTOCOL_ERROR")
        except (OSError, asyncio.IncompleteReadError):
            pass
        finally:
            self._fail("DISCONNECTED")

    async def close(self) -> None:
        if self._closing is None:
            self._fail("CLIENT_CLOSED")
            task = asyncio.current_task()
            if task is not None:
                self._callbacks.discard(task)
            self._closing = asyncio.create_task(self._drain())
        await asyncio.shield(self._closing)

    async def _drain(self) -> None:
        try:
            async with asyncio.timeout(35):
                await self.child.wait()
        except TimeoutError:
            if self.child.returncode is None:
                self.child.kill()
            await self.child.wait()
        self._reader.cancel()
        await asyncio.gather(self._reader, *self._callbacks, return_exceptions=True)
