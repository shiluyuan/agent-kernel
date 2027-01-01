#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
[ "$(uname -s)" = Linux ] || { echo 'Linux builder required' >&2; exit 1; }
out=${1:-"$root/target/packages"}
mkdir -p "$out"
out=$(cd "$out" && pwd)
cargo build --locked --release
# The Rust Host owns the runtime supervisor used by the Node facade. It is a
# separate Cargo package, so build it explicitly and ship it beside the Worker.
# Keep the target-dir calculation compatible with both the default per-package
# target directory and callers that set CARGO_TARGET_DIR for reproducible CI.
cargo build --manifest-path crates/agent-kernel-host/Cargo.toml --locked --release
npm run build:scripts
node target/ts-runtime/scripts/build-policy.mjs
binary=${CARGO_TARGET_DIR:-target}/release/agent-kernel
host_binary=${CARGO_TARGET_DIR:-crates/agent-kernel-host/target}/release/agent-kernel-host
version=$("$binary" --version | cut -d' ' -f2)
name="agent-kernel-$version-linux-$(uname -m)"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
base="$stage/$name"
mkdir -p "$base/bin" "$base/scripts" "$base/bridges/sdk-node" "$base/bridges/codex-cli" "$base/bindings/node" "$base/docs" "$base/examples"
install -m 755 "$binary" "$base/bin/agent-kernel"
install -m 755 "$host_binary" "$base/bin/agent-kernel-host"
cp README.md LICENSE "$base/"
cp target/ts-runtime/scripts/verify-engines.mjs target/ts-runtime/scripts/install-engines.mjs \
  target/ts-runtime/scripts/engine-selection.mjs target/ts-runtime/scripts/component-versions.mjs "$base/scripts/"
# Pin the built worker and client separately. The target needs neither Cargo nor source.
client_sha=$(sha256sum bindings/node/package.json | cut -d' ' -f1)
printf '{"worker":"%s","clientManifestSha256":"%s"}\n' "$version" "$client_sha" > "$base/scripts/components.json"
cp docs/*.md "$base/docs/"
cp -R docs/contracts docs/examples docs/releases "$base/docs/"
cp -R bridges/sdk-node/dist "$base/bridges/sdk-node/"
cp bridges/sdk-node/*.yml bridges/sdk-node/package*.json "$base/bridges/sdk-node/"
cp bridges/codex-cli/package*.json "$base/bridges/codex-cli/"
cp -R bindings/node/dist "$base/bindings/node/"
cp bindings/node/*.d.ts bindings/node/package.json bindings/node/README.md bindings/node/LICENSE "$base/bindings/node/"
for declaration_dir in local-mcp managed task-context; do
  mkdir -p "$base/bindings/node/$declaration_dir"
  cp bindings/node/$declaration_dir/*.d.ts "$base/bindings/node/$declaration_dir/"
done
# Preserve declaration files for the published subpath exports as well as root entries.
for declarations in local-mcp managed task-context; do
  mkdir -p "$base/bindings/node/$declarations"
  cp -R "bindings/node/$declarations"/*.d.ts "$base/bindings/node/$declarations/"
done
mkdir -p "$base/bindings/host"
cp -R bindings/host/dist "$base/bindings/host/"
cp bindings/host/*.d.ts bindings/host/package.json bindings/host/README.md bindings/host/LICENSE "$base/bindings/host/"
# Fail while staging if a generated runtime group was omitted. The release
# checker repeats these assertions against the final archive.
for required in \
  "$base/bindings/node/dist/runtime/runtime-connection.mjs" \
  "$base/bindings/node/dist/runtime/runtime-pool.mjs" \
  "$base/bindings/node/dist/runtime/runtime-supervisor.mjs" \
  "$base/bindings/host/dist/storage/store.mjs" \
  "$base/bindings/host/dist/storage/store-sql.mjs"; do
  test -f "$required"
done
# Avoid shipping stale optional modules left by an earlier build.
node --input-type=module - "$base" <<'JS'
import { copyFileSync } from "node:fs";
import { policyLayout } from "./target/ts-runtime/scripts/policy-layout.mjs";
for (const [binding, modules] of Object.entries(policyLayout)) {
  for (const feature of Object.keys(modules)) {
    const file = "bindings/" + binding + "/dist/" + feature + "-policy.wasm";
    copyFileSync(file, process.argv[2] + "/" + file);
  }
}
JS
cp target/ts-runtime/examples/*.mjs "$base/examples/"
epoch=${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct)}
tar --sort=name --mtime="@$epoch" --owner=0 --group=0 --numeric-owner -C "$stage" -czf "$stage/$name.tar.gz" "$name"
mv "$stage/$name.tar.gz" "$out/$name.tar.gz"
(cd "$out" && sha256sum "$name.tar.gz" > "$name.tar.gz.sha256")
python3 scripts/build-manifest.py "$out" --strict --artifact "$out/$name.tar.gz"
echo "$out/$name.tar.gz"
