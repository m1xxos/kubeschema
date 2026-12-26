#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
out=$(mktemp -d)
root="$out/kubeschema-zed"
corepack pnpm --filter @kubeschema/lsp-proxy deploy --legacy --prod "$root/server"
mkdir -p "$root/extension/src" dist
cp extensions/zed/{Cargo.toml,Cargo.lock,extension.toml,README.md} LICENSE "$root/extension/"
cp extensions/zed/src/lib.rs "$root/extension/src/"
cp extensions/zed/target/wasm32-wasip2/release/zed_kubeschema.wasm "$root/extension/extension.wasm"
cp extensions/zed/settings.example.json "$root/"
COPYFILE_DISABLE=1 tar --exclude='.modules.yaml' --exclude='.pnpm-workspace-state-v1.json' -czf dist/kubeschema-zed-0.1.0.tar.gz -C "$out" kubeschema-zed
