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
node scripts/build-policy.mjs
npm ci --prefix bridges/sdk-node
KERNEL_BIN="$PWD/target/release/agent-kernel" node --test test/*.test.mjs
```

Rebuild the local Rust policy modules after editing `src/policy/` with `node scripts/build-policy.mjs`. The Linux bundle and npm packages include the compiled modules. A worker-only Rust build needs no Wasm target.

For changes to storage or tools, demonstrate what happens when an acknowledgement is
lost or a run is cancelled. Exercise the [failure cases](docs/acceptance.md) that
apply. A local echo is sufficient for transport tests. Label live provider results
separately and avoid requiring paid access in a test.

## Send a pull request

Describe the user-visible change, how to reproduce it, and which checks you ran.
Mention any migration or rollback requirement. Keep unrelated formatting out of
the patch. Do not commit generated packages, databases, credentials or test logs.
