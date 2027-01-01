#!/bin/sh
# Independent, optional local distribution. Never modifies the Worker release.
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
python3 scripts/generate-managed-types.py --check
npm run build:scripts
out=${1:-"$root/target/managed-packages"}
mkdir -p "$out"
out=$(cd "$out" && pwd -P)
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-"$root/target"}
if [ -z "${KERNEL_HOST_BIN:-}" ]; then
    cargo build --release --locked --manifest-path crates/agent-kernel-host/Cargo.toml
    KERNEL_HOST_BIN="$CARGO_TARGET_DIR/release/agent-kernel-host"
fi
if [ -z "${KERNEL_PI_BIN:-}" ]; then
    cargo build --release --locked --manifest-path crates/agent-kernel-pi/Cargo.toml
    KERNEL_PI_BIN="$CARGO_TARGET_DIR/release/agent-kernel-pi"
fi
stage=$(mktemp -d "$out/.managed.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
base="$stage/package"
mkdir -p "$base/bin" "$base/sdk" "$base/docs/contracts" "$base/examples/python" "$base/examples/typescript"
install -m 755 "$KERNEL_HOST_BIN" "$base/bin/agent-kernel-host"
install -m 755 "$KERNEL_PI_BIN" "$base/bin/agent-kernel-pi"
cp LICENSE "$base/"
cp docs/managed-install.md "$base/README.md"
cp docs/contracts/managed-host.schema.json docs/contracts/capability-report.schema.json \
    docs/contracts/agent-app.schema.json "$base/docs/contracts/"
cp crates/agent-kernel-pi/README.md "$base/docs/pi-rpc.md"
cp examples/python/hello.py examples/python/gewu.py "$base/examples/python/"
cp target/ts-runtime/examples/typescript/hello.mjs \
   target/ts-runtime/examples/typescript/gewu.mjs "$base/examples/typescript/"
# Copy only these checked-in, public demo files, never a deployment or user DB.
python3 - "$base" <<'PY'
from pathlib import Path
import sys, shutil
for name in ("hello/agent.yaml", "hello/AGENTS.md", "gewu/agent.yaml", "gewu/AGENTS.md",
             "gewu/agents/analyst/AGENTS.md", "gewu/agents/reviewer/AGENTS.md",
             "gewu/skills/attribution/SKILL.md"):
    source = Path("examples/apps") / name
    if source.resolve(strict=True) != source.absolute():
        raise SystemExit(f"unexpected symlink at {source}")
    destination = Path(sys.argv[1]) / source
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, destination)
PY

# The existing npm package contains legacy entry points as well as /managed.
# Refuse to ship an incomplete client if the generated Wasm assets are absent.
node --input-type=module <<'JS'
import { checkPolicy, policyLayout } from "./target/ts-runtime/scripts/policy-layout.mjs";
import { readFileSync } from "node:fs";
for (const feature of Object.keys(policyLayout.node)) {
  const file = "bindings/node/dist/" + feature + "-policy.wasm";
  const module = new WebAssembly.Module(readFileSync(file));
  if (WebAssembly.Module.imports(module).length) throw Error("Unexpected imports in " + file);
  checkPolicy("node", feature, new WebAssembly.Instance(module).exports);
}
JS
npm pack ./bindings/node --silent --ignore-scripts --pack-destination "$base/sdk" >&2
# Keep stale build/ and egg-info files from contaminating the wheel, and
# leave no generated files next to the checked-in source.
mkdir -p "$stage/python/agent_kernel"
cp bindings/python/pyproject.toml bindings/python/README.md "$stage/python/"
cp bindings/python/agent_kernel/*.py bindings/python/agent_kernel/py.typed "$stage/python/agent_kernel/"
if command -v uv >/dev/null 2>&1; then
    uv build --wheel --out-dir "$base/sdk" "$stage/python" >&2
else
    python3 -m pip wheel --disable-pip-version-check --no-deps --wheel-dir "$base/sdk" "$stage/python" >&2
fi
python3 - "$base" "$out" <<'PY'
from pathlib import Path
import gzip, hashlib, json, os, platform, re, subprocess, sys, tarfile, zipfile

base, out = map(Path, sys.argv[1:])
def digest(path):
    hasher = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()

def version(crate):
    text = Path(f"crates/{crate}/Cargo.toml").read_text(encoding="utf8")
    match = re.search(r"^\s*version\s*=\s*\"([^\"]+)\"", text, re.MULTILINE)
    if not match:
        raise SystemExit(f"Missing package version in {crate}")
    return match.group(1)

system, cpu = platform.system().lower(), platform.machine().lower()
arch = {"arm64":"aarch64", "aarch64":"aarch64", "x86_64":"x86_64"}.get(cpu)
if system not in ("linux", "darwin") or not arch:
    raise SystemExit("Unsupported native packaging platform")
for path in (base / "bin").iterdir():
    info = subprocess.check_output(["file", "-b", str(path)], text=True).lower()
    if not (("mach-o" if system == "darwin" else "elf") in info and
            any(name in info for name in (["x86-64", "x86_64"] if arch == "x86_64" else ["aarch64","arm64"]))):
        raise SystemExit(f"Unexpected native format for {path.name}")
wheel, = (base / "sdk").glob("*.whl")
client, = (base / "sdk").glob("*.tgz")
with zipfile.ZipFile(wheel) as archive:
    if not {"agent_kernel/__init__.py","agent_kernel/_transport.py","agent_kernel/_wire.py","agent_kernel/py.typed"} <= set(archive.namelist()):
        raise SystemExit("Incomplete Python SDK")
with tarfile.open(client) as archive:
    manifest = json.load(archive.extractfile("package/package.json"))
    required = {"package/dist/managed/index.mjs", "package/dist/managed/wire.generated.d.mts",
                "package/dist/managed/wire.generated.mjs", "package/dist/worker-frames.mjs",
                "package/dist/kernel-policy.wasm", "package/dist/provider-policy.wasm",
                "package/dist/workflow-policy.wasm"}
    if not required <= set(archive.getnames()) or "./managed" not in manifest["exports"]:
        raise SystemExit("Incomplete managed npm subpath")
name = f"agent-kernel-managed-{version('agent-kernel-host')}-{system}-{arch}"
files = sorted(p for p in base.rglob("*") if p.is_file())
metadata = {
    "protocol": 1, "platform": system, "arch": arch,
    "hostVersion": version("agent-kernel-host"), "adapterVersion": version("agent-kernel-pi"),
    "nodeClientVersion": manifest["version"], "pythonWheel": wheel.name,
    "sha256": {str(p.relative_to(base)): digest(p) for p in files},
}
(base / "manifest.json").write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf8")
epoch = int(os.environ.get("SOURCE_DATE_EPOCH", 0))
path = base.parent / (name + ".tar.gz")
with path.open("wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", mtime=epoch) as stream:
    with tarfile.open(fileobj=stream, mode="w|") as archive:
        for asset in [*files, base / "manifest.json"]:
            entry = tarfile.TarInfo(f"{name}/{asset.relative_to(base)}")
            entry.size = asset.stat().st_size
            entry.mode = 0o755 if asset.parent == base / "bin" else 0o644
            entry.mtime = epoch
            with asset.open("rb") as f:
                archive.addfile(entry, f)
sidecar = path.with_suffix(".gz.sha256")
sidecar.write_text(f"{digest(path)}  {path.name}\n", encoding="utf8")
path.replace(out / path.name)
sidecar.replace(out / sidecar.name)
print(out / path.name)
PY

# Keep the checksum manifest outside the archive so it can contain the
# archive's own SHA-256 without a self-referential hash.
managed_artifact=$(ls -t "$out"/agent-kernel-managed-*.tar.gz 2>/dev/null | head -n 1 || true)
test -n "$managed_artifact"
python3 scripts/build-manifest.py "$out" --strict --artifact "$managed_artifact"
