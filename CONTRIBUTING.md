# Contributing to Agent Kernel

[中文开发指南](docs/contributing.md) · [MIT](LICENSE)

Start with one small, reproducible case. Include package versions, the operating system,
expected behavior and the shortest event sequence that demonstrates the issue.
Use synthetic examples. Remove keys, local paths, private messages and customer files
from patches, screenshots and logs.

## Test a runtime change

Use Linux, stable Rust and Node.js 24.9+.

```sh
cargo fmt --check
cargo clippy --locked --all-targets --all-features -- -D warnings
cargo test --locked --all-features
cargo build --locked --release
rustup target add wasm32-unknown-unknown
npm ci --no-audit --no-fund
npm run build:runtime
node target/ts-runtime/scripts/build-policy.mjs
node target/ts-runtime/scripts/build-gateway.mjs
node --test target/ts-runtime/bindings/gateway/test.mjs
npm ci --prefix bridges/sdk-node
KERNEL_BIN="$PWD/target/release/agent-kernel" node --test target/ts-runtime/test/*.test.mjs
```

Run `node target/ts-runtime/scripts/build-policy.mjs` after editing `src/policy/`, `src/decisions/` or `src/gateway/`. For gateway changes, also run `node target/ts-runtime/scripts/build-gateway.mjs` to rebuild the standalone module and its generated level lists. The Linux bundle and npm packages include the compiled modules. A worker-only Rust build needs no Wasm target.

For changes to storage or tools, demonstrate what happens when an acknowledgement is
lost or a run is cancelled. Exercise the [failure cases](docs/acceptance.md) that
apply. A local echo is sufficient for transport tests. Label live provider results
separately and avoid requiring paid access in a test.

## Send a pull request

Describe the user-visible change, how to reproduce it, and which checks you ran.
Mention any migration or rollback requirement. Keep unrelated formatting out of
the patch. Do not commit generated packages, databases, credentials or test logs.
