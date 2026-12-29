#!/bin/sh
# Build an ephemeral scratch image from two prebuilt static Linux binaries.
# The running fixture has loopback only. No credentials or worktrees are mounted.
set -eu
: "${KERNEL_TICKET_BIN:?set KERNEL_TICKET_BIN to the static Linux native_ticket executable}"
: "${KERNEL_CODEX_BIN:?set KERNEL_CODEX_BIN to the pinned static Linux codex executable}"
case "$#:$*" in
  0:|1:allow|1:deny|1:crash) ;;
  *) echo 'usage: scripts/check-native-host.sh [allow|deny|crash]' >&2; exit 2 ;;
esac
platform=
for binary in "$KERNEL_TICKET_BIN" "$KERNEL_CODEX_BIN"; do
  [ -f "$binary" ] || { echo "Missing executable $binary" >&2; exit 2; }
  description=$(LC_ALL=C file -bL "$binary")
  case "$description" in
    *ELF*x86-64*) detected=linux/amd64 ;;
    *ELF*aarch64*) detected=linux/arm64 ;;
    *) echo "Expected a Linux x86-64 or ARM64 ELF executable, got $description" >&2; exit 2 ;;
  esac
  case "$description" in
    *"statically linked"*|*"static-pie linked"*) ;;
    *) echo "A scratch image needs a static executable, got $description" >&2; exit 2 ;;
  esac
  if [ -n "$platform" ] && [ "$platform" != "$detected" ]; then
    echo 'native_ticket and Codex have different architectures' >&2
    exit 2
  fi
  platform=$detected
  printf '%s  %s\n' "$binary" "$description" >&2
done
dir=$(mktemp -d)
tag="agent-kernel-native-check:$(basename "$dir" | tr '[:upper:]' '[:lower:]')"
cleanup() {
  if [ -s "$dir/cid" ]; then
    docker rm -f "$(cat "$dir/cid")" >/dev/null 2>&1 || :
  fi
  if [ -s "$dir/image" ]; then
    docker image rm "$tag" >/dev/null 2>&1 || :
  fi
  rm -rf -- "$dir"
}
trap cleanup EXIT
trap 'exit 1' INT HUP TERM
mkdir "$dir/image-context"
cp -L "$KERNEL_TICKET_BIN" "$dir/image-context/native_ticket"
cp -L "$KERNEL_CODEX_BIN" "$dir/image-context/codex"
chmod 0555 "$dir/image-context/native_ticket" "$dir/image-context/codex"
cat > "$dir/image-context/Dockerfile" <<'DOCKER'
FROM scratch
COPY native_ticket codex /bin/
ENV KERNEL_CODEX_BIN=/bin/codex
USER 65534:65534
ENTRYPOINT ["/bin/native_ticket"]
DOCKER
docker build --network none --platform "$platform" --tag "$tag" \
  --iidfile "$dir/image" "$dir/image-context" >&2
docker run --rm --init --cidfile "$dir/cid" --platform "$platform" \
  --network none --read-only --tmpfs /tmp:rw,exec,nosuid,nodev,mode=1777 \
  --cap-drop ALL --security-opt no-new-privileges "$tag" "$@"
