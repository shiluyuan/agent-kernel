#!/usr/bin/env python3
"""Smoke-test a trusted, locally built managed package and both SDKs offline."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def digest(path):
    hasher = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def unpack(archive, stage):
    checksum = Path(str(archive) + ".sha256").read_text().strip()
    require(checksum == f"{digest(archive)}  {archive.name}", "Archive checksum mismatch")
    folder = archive.name.removesuffix(".tar.gz")
    with tarfile.open(archive, "r:gz") as package:
        for item in package:
            name = Path(item.name)
            require(item.isfile() and name.parts[:1] == (folder,) and ".." not in name.parts,
                    "Expected only regular files in the package directory")
            target = stage / name
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as f:
                f.write(package.extractfile(item).read())
            target.chmod(item.mode & 0o755)
    root = stage / folder
    manifest = json.loads((root / "manifest.json").read_text())
    actual = {str(p.relative_to(root)): digest(p) for p in root.rglob("*")
              if p.is_file() and p != root / "manifest.json"}
    require(manifest["protocol"] == 1 and manifest["sha256"] == actual, "Manifest mismatch")
    print(f"Verified {len(actual)} package files")
    return root


def smoke(root):
    home = root / ".empty"
    home.mkdir()
    host = root / "bin" / "agent-kernel-host"

    def run(*argv, native=False):
        env = {"AGENT_KERNEL_HOST": str(host), "HOME": str(home), "LANG": "C.UTF-8",
               "PATH": str(home) if native else os.environ["PATH"]}
        return subprocess.check_output(argv, text=True, encoding="utf8", timeout=60,
                                       cwd=root, env=env).strip()

    app = "examples/apps/hello"
    preview = json.loads(run(host, "check", app, "--offline", native=True))
    require(preview["loopbackOnly"] is True, "Expected isolated loopback app")
    result = json.loads(run(host, "run", app, "--input", "hi", native=True))
    require(result["status"] == "succeeded" and result["text"] == "echo hi", "Native hello failed")
    print("Native hello with empty PATH passed")

    wheel, = (root / "sdk").glob("*.whl")
    client, = (root / "sdk").glob("*.tgz")
    run(sys.executable, "-m", "venv", ".venv")
    python = root / ".venv/bin/python"
    run(python, "-m", "pip", "install", "--no-index", "--no-deps", wheel)
    run("npm", "install", "--prefix", ".", "--offline", "--no-save", "--ignore-scripts",
        "--no-audit", "--no-fund", client)
    expected = "echo 概括这份材料"
    require(run(python, "examples/python/hello.py") == expected, "Python hello failed")
    require(run("node", "examples/typescript/hello.mjs") == expected, "TypeScript hello failed")
    print("Offline Python and TypeScript hello passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="kernel-install-") as folder:
        smoke(unpack(args.archive, Path(folder).resolve()))
