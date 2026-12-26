# Kubeschema for Zed

Schema-driven completion and validation for Kubernetes YAML — including CRDs — with the schema
chosen from each document's `apiVersion` and `kind` rather than the file path.

Zed has no API for choosing a schema from a document's contents, so this extension does not resolve
schemas itself. It starts [`@kubeschema/lsp-proxy`](../../packages/lsp-proxy), which wraps the real
`yaml-language-server` and answers its schema questions. Because the proxy *is* a
yaml-language-server, formatting, folding and everything else keep working.

## What is verified, and what is not

The proxy is covered by two suites:

- `e2e.test.ts` — spawns the real language server and asserts per-document schemas, the schema
  label, re-resolution when a `kind:` changes, and incremental edits.
- `zed-client.test.ts` — drives the proxy the way **Zed** does, which differs from VSCode in three
  ways that all matter here: settings arrive through `initializationOptions` and answers to
  `workspace/configuration` pulls rather than a `didChangeConfiguration` push, text is synchronised
  incrementally, and the process is spawned by absolute path from an unrelated working directory
  with a bare `PATH` that has no `node` on it.

`pnpm zed:check` verifies the manifest, the licence, and that the script path the extension hands
to Zed matches what the npm package actually publishes.

## GitHub release

Extract the entire archive. Merge the included settings.example.json into Zed settings with absolute paths to Node and server/bin/kubeschema-lsp.mjs. Run **zed: install dev extension** on the extracted extension directory. The binary override avoids npm installation. Keep the extracted directory in place.

## Setup

```jsonc
// ~/.config/zed/settings.json
{
  "languages": {
    // Zed's own instance is disabled: the proxy is a yaml-language-server, and running both would
    // mean two servers and duplicate diagnostics.
    "YAML": { "language_servers": ["kubeschema", "!yaml-language-server"] }
  },
  "lsp": {
    "kubeschema": {
      "settings": {
        "yaml": {
          "validate": true,
          // redhat's built-in CRD auto-detect drops every core `v1` resource and 404s on unknown
          // groups; kubeschema replaces it.
          "kubernetesCRDStore": { "enable": false }
        },
        "kubeschema": {
          "ignore": ["**/templates/**", "**/charts/**"]
        }
      }
    }
  }
}
```

One settings block feeds both consumers: `settings.yaml.*` reaches the real language server and
`settings.kubeschema.*` is read by the proxy.

### Against a local checkout

**Required until the proxy is published.** Without this block the extension installs and loads, and
then the language server never starts — Zed reports it only in `zed: open log`:

```
Failed to start language server "kubeschema": failed to execute npm info subcommand:
E404 ... '@kubeschema/lsp-proxy@*' could not be found
```

```jsonc
"lsp": {
  "kubeschema": {
    "binary": {
      "path": "/absolute/path/to/kubeschema/packages/lsp-proxy/bin/kubeschema-lsp.mjs",
      "arguments": ["--stdio"]
    }
  }
}
```

Build it first with `pnpm --filter @kubeschema/lsp-proxy build`. The script carries a `node`
shebang and the executable bit, so Zed can run it directly. An explicit `binary.path` skips the npm
install entirely, which is what makes this work before the package is published.

Install the extension itself with `zed: install dev extension` pointed at `extensions/zed`. That
needs a Rust toolchain with the `wasm32-wasip2` target; `pnpm zed:build` compiles it the same way
Zed will.

**Zed compiles the extension itself, by running `rustc` from the PATH it inherited** — so a `.wasm`
built here proves nothing about whether Zed can build one. It reports only

```
Failed to install dev extension: failed to compile Rust extension
```

with the real cause in `zed: open log`, usually `failed to run rustc: No such file or directory`.
The common way to end up there is Homebrew's `rustup`, which is keg-only: the toolchain installs
fine and `rustup` works, but the `cargo`/`rustc` shims sit in `$(brew --prefix rustup)/bin`, which
nothing adds to PATH. Put that on PATH in your shell profile and restart Zed, which reads the login
shell's environment at startup. `pnpm zed:check` verifies this before Zed has to.

## Manual checklist

Run Zed with `zed --foreground` so the language server's stderr is visible.

1. **It starts.** Open any `.yaml` file. `zed: open log` should show kubeschema starting with no
   spawn error. A wrong `binary.path` shows up here and nowhere else.
2. **Schemas resolve.** Open a HelmRelease and add `intervall: 5m` under `spec:`. It should be
   flagged, and the message should name `helm.toolkit.fluxcd.io/v2 HelmRelease`.
3. **Completion works.** On a fresh line under `spec:`, type a letter or two — schema fields should
   appear.
4. **Multi-document files.** Open a file holding a Namespace and a HelmRelease separated by `---`.
   A mistake in the second must be reported against the second document's schema, not the first.
5. **Insert a resource.** In an empty YAML document or on a new line after `---`, type `Depl`
   and select `Deployment` (`apps/v1`). Press Tab to move through the manifest fields. In Helm
   `values.yaml`, completion continues to show fields from the associated chart schema.
6. **Chart templates are left alone.** Open a Helm chart template — one with `{{- if }}` in it.
   There should be no diagnostics at all.
7. **Formatting still works**, since the proxy is the language server Zed would otherwise run
   itself.

These assert the same properties as `zed-client.test.ts`; running them by hand is what confirms Zed
drives the proxy the way that test assumes.

The proxy caches downloaded schemas under `$XDG_CACHE_HOME/kubeschema/schemas` (default
`~/.cache/kubeschema/schemas`). Previously cached schemas remain available offline.

## Open the Helm chart on Artifact Hub

Place the cursor in a HelmRelease, Argo CD Application or bound values document. From
Cmd+Shift+P choose **editor: toggle code actions**, then **Kubeschema: Open … on Artifact Hub**.
For quicker access, add `"artifacthub": "editor::ToggleCodeActions"` under `command_aliases`
in your Zed settings. Type the complete alias in the palette.
