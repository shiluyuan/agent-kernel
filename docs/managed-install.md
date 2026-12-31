# Managed Host offline installation

This optional distribution contains a native Host v1, a separate experimental Pi adapter, TypeScript and Python clients, and local examples. Select the archive for the target OS and CPU. The native binaries must be compatible with the target system libraries. No provider, credential, database or third-party CLI is installed. The default hello example runs the embedded Worker and a local Rust echo process. It never sends a model prompt.

Verify the archive against its SHA-256 value from a trusted distribution channel before extracting. Run the following commands from the extracted directory. The Host itself needs neither Node nor Python. The Python example needs Python 3.11+ and the TypeScript example uses Node 24.

```sh
export AGENT_KERNEL_HOST="$PWD/bin/agent-kernel-host"
"$AGENT_KERNEL_HOST" check examples/apps/hello --offline
"$AGENT_KERNEL_HOST" run examples/apps/hello --input hi
```

## Python

```sh
python3 -m venv .venv
.venv/bin/python -m pip install --no-index --no-deps sdk/*.whl
.venv/bin/python examples/python/hello.py
```

## TypeScript

```sh
npm install --offline --no-save --ignore-scripts --no-audit --no-fund ./sdk/*.tgz
node target/ts-runtime/examples/typescript/hello.mjs
```

The import is `@shiluyuan/agent-kernel-client/managed`. In both languages pass a trusted executable path as `binary` and its SHA-256 digest as `sha256` to pin the executable. `manifest.json` lists component versions, platform and per-file hashes. The manifest is integrity metadata. Verify its source before trusting the values.

Both `gewu` examples use synthetic callbacks. They require an explicitly authorized, separate deployment and database. Omitting the question performs a preview. The Pi adapter is disabled by default. Its protocol pin and limitations are documented in `docs/pi-rpc.md`.

## Building from the repository

Run `scripts/package-managed.sh` on the target OS and architecture. The script checks that the SDK wire types, receipt statuses and service error codes match `docs/contracts/managed-host.schema.json`. When changing that contract, regenerate both clients with `python3 scripts/generate-managed-types.py` and verify with `python3 scripts/generate-managed-types.py --check`. It builds locked release binaries from the two standalone Rust manifests, packs the existing npm package, builds a wheel with uv or pip and writes an archive and checksum under `target/managed-packages`. Pass an output directory as the first argument to change it. The builder requires Rust, a C compiler, Node 24, npm, Python 3.11+, `file` and the existing generated Node policy Wasm files. When starting from a fresh checkout, follow the repository's Wasm build instructions. Supplying `KERNEL_HOST_BIN` and `KERNEL_PI_BIN` uses prebuilt native executables. Build dependencies may require a local cache or network access. The installed package does not need a Rust compiler.

To test a trusted local build before distributing it, run `python3 scripts/check-managed-package.py /path/to/archive.tar.gz` in the repository. This checks both the archive checksum and the full file manifest, then runs the native hello with an empty executable search path and tests offline installation and execution of both SDKs in a temporary directory. The checker runs code from the archive. It requires a trusted build and is not a signature verifier.

## Authorizing managed tools

For Claude, grant `callback-tools: host-mcp` together with native `mcp` and `approval` in the deployment. The Worker policy must allow all three capabilities, declare each selected callback tool with a read-only descriptor, and leave the server name `kernel_host` unused. Handle each approval in the client. A private child cannot receive interactive approval, so assign tool-using children a separate authorized callback-capable profile, such as DSH or Codex. This distribution does not include a Messages-to-Responses converter. Select a compatible model endpoint or provide a separately managed gateway.
