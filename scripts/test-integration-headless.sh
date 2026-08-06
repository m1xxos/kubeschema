#!/usr/bin/env bash
# Run the VSCode integration suite without a window appearing.
#
# The test instance is a real editor: on macOS it opens, takes focus and cannot be hidden, which
# makes running it while someone is working genuinely disruptive. Inside a Linux container it can
# draw into Xvfb instead, so the same suite runs invisibly — and this is the shape a CI job will
# take anyway.
#
# Slower than the native run, since the container downloads VSCode and the two extensions on a cold
# cache. `.vscode-test` is mounted so that only happens once.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="kubeschema-integration:node20"

if ! docker info >/dev/null 2>&1; then
  echo "docker is not running; use 'pnpm --filter kubeschema test:integration' instead" >&2
  exit 1
fi

# Always built rather than only when missing: the layer cache makes a no-op rebuild instant, and a
# stale image after an edit to the Dockerfile fails in ways that look like test failures.
docker build -q -t "$IMAGE" -f "$REPO/scripts/integration.Dockerfile" "$REPO/scripts" >/dev/null

# node_modules is deliberately not mounted: it holds darwin-arm64 esbuild and Electron binaries
# that cannot run under Linux, so the container installs its own into an anonymous volume.
docker run --rm -t \
  -v "$REPO:/work" \
  -v kubeschema-node-modules:/work/node_modules \
  -v kubeschema-vscode-test:/work/packages/vscode/.vscode-test \
  -v kubeschema-pnpm-store:/pnpm-store \
  -w /work \
  -e CI=1 \
  "$IMAGE" \
  bash -lc '
    set -euo pipefail
    corepack enable >/dev/null 2>&1 || true

    # The store lives in a volume: left at its default it lands inside the mounted repository and
    # leaves a .pnpm-store directory behind on the host.
    corepack pnpm install --frozen-lockfile --prefer-offline --store-dir /pnpm-store/v3

    xvfb-run -a --server-args="-screen 0 1280x1024x24" \
      corepack pnpm --filter kubeschema test:integration
  '
