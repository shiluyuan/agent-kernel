#!/usr/bin/env python3
"""Write a reproducible build manifest beside release artifacts.

The manifest is deliberately external to the archives. An archive cannot
contain its own SHA-256 without creating a self-referential checksum.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent


def run(*command: str) -> str:
    try:
        return subprocess.check_output(command, cwd=ROOT, text=True).strip()
    except (FileNotFoundError, subprocess.CalledProcessError):
        return "unavailable"


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def package_versions() -> dict[str, str]:
    result: dict[str, str] = {}
    cargo_files = [
        ROOT / "Cargo.toml",
        ROOT / "crates/agent-kernel-host/Cargo.toml",
        ROOT / "crates/agent-kernel-pi/Cargo.toml",
    ]
    for path in cargo_files:
        if not path.is_file():
            continue
        text = path.read_text(encoding="utf-8")
        section = text.split("[package]", 1)[-1].split("[", 1)[0]
        name = next(
            (line.split("=", 1)[1].strip().strip('"')
             for line in section.splitlines()
             if line.strip().startswith("name =")),
            None,
        )
        version = next(
            (line.split("=", 1)[1].strip().strip('"')
             for line in section.splitlines()
             if line.strip().startswith("version =")),
            None,
        )
        if name and version:
            result[name] = version

    for relative in (
        "bindings/node/package.json",
        "bindings/host/package.json",
        "bindings/gateway/package.json",
        "bridges/sdk-node/package.json",
        "bridges/codex-cli/package.json",
    ):
        path = ROOT / relative
        if path.is_file():
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data.get("name"), str) and isinstance(data.get("version"), str):
                result[data["name"]] = data["version"]

    pyproject = ROOT / "bindings/python/pyproject.toml"
    if pyproject.is_file():
        for line in pyproject.read_text(encoding="utf-8").splitlines():
            if line.startswith("name = ") or line.startswith("version = "):
                key, value = line.split("=", 1)
                result["python:" + key.strip()] = value.strip().strip('"')
    return dict(sorted(result.items()))


def harness_versions() -> dict[str, str]:
    def dependency(path: str, name: str) -> str:
        data = json.loads((ROOT / path).read_text(encoding="utf-8"))
        return str(data.get("dependencies", {}).get(name, "unavailable"))

    return {
        "codex": dependency("bridges/codex-cli/package.json", "@openai/codex"),
        "dsh": dependency("bridges/sdk-node/package.json", "@deepseek-ai/dsh-sdk-client"),
        "claude": dependency(
            "bridges/sdk-node/package.json", "@anthropic-ai/claude-agent-sdk"
        ),
        "acp": "built-in",
    }


def test_field(name: str, default: object) -> object:
    raw = os.environ.get(name)
    if raw is None:
        return default
    if name == "KERNEL_MODEL_TEST_MATRIX":
        try:
            return json.loads(raw)
        except json.JSONDecodeError as exc:
            raise SystemExit(f"{name} must contain JSON: {exc}") from exc
    return raw


def source_digest(candidates: tuple[str, ...]) -> tuple[str | None, str | None]:
    for relative in candidates:
        path = ROOT / relative
        if path.is_file():
            return relative, digest(path)
    return None, None


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path, help="directory for BUILD-MANIFEST.json")
    parser.add_argument("--artifact", action="append", default=[], type=Path)
    parser.add_argument("--strict", action="store_true", help="fail when generated digests are unavailable")
    args = parser.parse_args()
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)

    epoch = os.environ.get("SOURCE_DATE_EPOCH")
    if epoch:
        build_time = datetime.fromtimestamp(int(epoch), timezone.utc).isoformat()
    else:
        build_time = datetime.now(timezone.utc).isoformat()

    artifacts = []
    for raw in args.artifact:
        path = raw if raw.is_absolute() else (ROOT / raw)
        path = path.resolve()
        if not path.is_file():
            raise SystemExit(f"missing artifact: {path}")
        artifacts.append({"filename": path.name, "sha256": digest(path)})

    protocol_path, protocol_digest = source_digest(
        ("bindings/node/dist/protocol.generated.mjs",)
    )
    schema_path, schema_digest = source_digest(
        ("docs/contracts/runtime-event.schema.json",)
    )
    mapping_path, mapping_digest = source_digest(
        ("docs/contracts/runtime-to-ui.v1.json",)
    )
    policy_digests: dict[str, str] = {}
    for root in (ROOT / "bindings/node/dist", ROOT / "bindings/host/dist"):
        if root.is_dir():
            for path in sorted(root.glob("*-policy.wasm")):
                policy_digests[str(path.relative_to(ROOT))] = digest(path)
    if args.strict and (not protocol_digest or not schema_digest or not mapping_digest or not policy_digests):
        raise SystemExit("generated protocol, schema, mapping and policy digests are required")

    manifest = {
        "manifestVersion": 1,
        "gitCommit": run("git", "rev-parse", "HEAD"),
        "buildTime": build_time,
        "platform": {"system": platform.system().lower(), "arch": platform.machine()},
        "rustVersion": run("rustc", "--version"),
        "nodeVersion": run("node", "--version"),
        "packageVersions": package_versions(),
        "harnessVersions": harness_versions(),
        "modelTestMatrix": test_field("KERNEL_MODEL_TEST_MATRIX", []),
        "testCommand": test_field("KERNEL_TEST_COMMAND", "not-recorded"),
        "testResult": test_field("KERNEL_TEST_RESULT", "not-recorded"),
        "artifacts": artifacts,
        "artifactFilename": artifacts[0]["filename"] if len(artifacts) == 1 else None,
        "artifactSha256": artifacts[0]["sha256"] if len(artifacts) == 1 else None,
        "generatedProtocolDigest": protocol_digest or "unavailable",
        "generatedProtocolPath": protocol_path or "unavailable",
        "runtimeEventSchemaDigest": schema_digest or "unavailable",
        "runtimeEventSchemaPath": schema_path or "unavailable",
        "runtimeToUiMappingDigest": mapping_digest or "unavailable",
        "runtimeToUiMappingPath": mapping_path or "unavailable",
        "policyWasmDigest": policy_digests,
    }
    required = {
        "manifestVersion", "gitCommit", "buildTime", "rustVersion", "nodeVersion",
        "packageVersions", "harnessVersions", "modelTestMatrix", "testCommand",
        "testResult", "artifacts", "generatedProtocolDigest", "runtimeEventSchemaDigest",
        "runtimeToUiMappingDigest", "policyWasmDigest",
    }
    missing = required - manifest.keys()
    if missing:
        raise SystemExit("BUILD-MANIFEST missing fields: " + ", ".join(sorted(missing)))
    for artifact in manifest["artifacts"]:
        if set(artifact) != {"filename", "sha256"} or len(artifact["sha256"]) != 64:
            raise SystemExit("Invalid artifact checksum entry")
    if len(manifest["artifacts"]) == 1 and (
        manifest["artifactFilename"] != manifest["artifacts"][0]["filename"]
        or manifest["artifactSha256"] != manifest["artifacts"][0]["sha256"]
    ):
        raise SystemExit("Invalid singular artifact checksum fields")
    for field in (
        "generatedProtocolDigest", "runtimeEventSchemaDigest", "runtimeToUiMappingDigest"
    ):
        value = manifest[field]
        if value != "unavailable" and len(value) != 64:
            raise SystemExit(f"Invalid {field}")
        if args.strict and value == "unavailable":
            raise SystemExit(f"Missing required release source digest: {field}")
    if args.strict:
        for field in ("gitCommit", "rustVersion", "nodeVersion"):
            if manifest[field] == "unavailable":
                raise SystemExit(f"Missing required release metadata: {field}")
    destination = output / "BUILD-MANIFEST.json"
    destination.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(destination)
    return 0


if __name__ == "__main__":
    sys.exit(main())
