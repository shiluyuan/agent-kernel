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
node scripts/build-policy.mjs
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
cp scripts/verify-engines.mjs scripts/install-engines.mjs scripts/engine-selection.mjs scripts/component-versions.mjs "$base/scripts/"
# Pin the built worker and client separately. The target needs neither Cargo nor source.
client_sha=$(sha256sum bindings/node/package.json | cut -d' ' -f1)
printf '{"worker":"%s","clientManifestSha256":"%s"}\n' "$version" "$client_sha" > "$base/scripts/components.json"
cp docs/*.md "$base/docs/"
cp -R docs/contracts docs/examples docs/releases "$base/docs/"
cp bridges/sdk-node/*.mjs bridges/sdk-node/*.yml bridges/sdk-node/package*.json "$base/bridges/sdk-node/"
cp bridges/codex-cli/package*.json "$base/bridges/codex-cli/"
cp bindings/node/*.mjs bindings/node/*.d.ts bindings/node/package.json bindings/node/README.md bindings/node/LICENSE "$base/bindings/node/"
cp -R bindings/node/task-context bindings/node/local-mcp bindings/node/managed bindings/node/runtime "$base/bindings/node/"
mkdir -p "$base/bindings/host"
cp bindings/host/*.mjs bindings/host/*.d.ts bindings/host/package.json bindings/host/README.md bindings/host/LICENSE "$base/bindings/host/"
cp -R bindings/host/storage "$base/bindings/host/"
# Fail while staging if a generated runtime group was omitted. The release
# checker repeats these assertions against the final archive.
for required in \
  "$base/bindings/node/runtime/runtime-connection.mjs" \
  "$base/bindings/node/runtime/runtime-pool.mjs" \
  "$base/bindings/node/runtime/runtime-supervisor.mjs" \
  "$base/bindings/host/storage/store.mjs" \
  "$base/bindings/host/storage/store-sql.mjs"; do
  test -f "$required"
done
# Avoid shipping stale optional modules left by an earlier build.
node --input-type=module - "$base" <<'JS'
import { copyFileSync } from "node:fs";
import { policyLayout } from "./scripts/policy-layout.mjs";
for (const [binding, modules] of Object.entries(policyLayout)) {
  for (const feature of Object.keys(modules)) {
    const file = "bindings/" + binding + "/" + feature + "-policy.wasm";
    copyFileSync(file, process.argv[2] + "/" + file);
  }
}
JS
cp examples/*.mjs "$base/examples/"
epoch=${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct)}
tar --sort=name --mtime="@$epoch" --owner=0 --group=0 --numeric-owner -C "$stage" -czf "$stage/$name.tar.gz" "$name"
mv "$stage/$name.tar.gz" "$out/$name.tar.gz"
(cd "$out" && sha256sum "$name.tar.gz" > "$name.tar.gz.sha256")
echo "$out/$name.tar.gz"
