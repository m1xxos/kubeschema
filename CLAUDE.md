# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

Node ≥ 20 and pnpm via corepack. **Use `corepack pnpm`, not bare `pnpm`** — the version is pinned to
10.34.5 in `package.json` because pnpm 11 requires Node 22, and a bare `pnpm` outside the repo root
picks the wrong one and fails on `node:sqlite`.

```bash
corepack pnpm build              # all packages (tsup)
corepack pnpm typecheck          # tsc --noEmit, every package
corepack pnpm test               # vitest: core unit tests + lsp-proxy e2e (~207)
corepack pnpm test:watch

# one test file / one test
corepack pnpm --filter @kubeschema/core exec vitest run test/resolve.test.ts
corepack pnpm --filter @kubeschema/core exec vitest run -t 'name of the test'

# real VSCode, downloads an editor and installs redhat.vscode-yaml + vscode-kubernetes-tools (~2 min)
corepack pnpm test:integration            # opens a window and steals focus — disruptive to run casually
corepack pnpm test:integration:headless   # same suite in a container under Xvfb; prefer this one

corepack pnpm coverage -- --dir ~/some/gitops-repo   # what fraction of a real repo resolves
corepack pnpm build:index                            # regenerate packages/core/data/index.json
corepack pnpm zed:build && corepack pnpm zed:check   # Zed extension (wasm32-wasip2) + manifest checks

corepack pnpm --filter kubeschema package            # .vsix
code --install-extension packages/vscode/dist/kubeschema-0.1.0.vsix --force
```

`test:integration` rebuilds core first (`pretest:integration`) — without that, newly exported core
symbols fail at runtime with "No matching export".

The headless runner needs Docker. VSCode, `node_modules` and the pnpm store live in named volumes,
so only the first run pays for the 320 MB editor download.

## Architecture

### The protocol, and the one constraint everything bends around

`yaml-language-server` supports content-driven schema selection: after a
`yaml/registerCustomSchemaRequest` notification it stops matching file globs and instead asks the
*client* two questions — `custom/schema/request` (document URI → schema URI) and
`custom/schema/content` (schema URI → JSON text). VSCode reaches this through
`redhat.vscode-yaml`'s `registerContributor`; Zed/Neovim/Helix through `packages/lsp-proxy`, which
wraps the real server. Resolution logic is therefore identical in both editors and lives entirely
in `packages/core`.

**`requestSchema` must be synchronous. `requestSchemaContent` is awaited and may be async.** This is
the single most load-bearing fact in the codebase, spelled out in the comments at the top of
`packages/vscode/src/yaml-api.ts` and above `SchemaResolver` in `packages/core/src/resolve.ts`.
A Promise returned from the first is pushed into the schema-URI array as an object and silently
breaks resolution, and it runs on every validation, completion and hover — so it must not touch the
network or the disk.
Anything expensive belongs in the content callback.

### `SchemaResolver` payload shape (measured, not guessed)

`buildPayload` in `packages/core/src/resolve.ts` emits `{title, name, schemaSequence}`, one sequence
entry per `---` section. Three details are load-bearing and each was found by breaking something:

- **`title` and `name`, on both the wrapper and each entry.** The status bar answers
  `yaml/get/jsonSchema`, which reports only `title`; the code lens calls `getSchemaTitle`, which
  prefers `name`. Setting one leaves the other showing a raw `kubeschema://` URI.
- **`url` explicitly on each entry.** When a second extension also contributes a schema
  (vscode-kubernetes-tools does, once it has a cluster) the server merges them into one `allOf`, and
  the code lens is built by collecting each branch's `url`. A branch without one contributes no lens.
- **Extra schemas go in `allOf`, never as sibling properties next to `$ref`.** `$ref` resolution
  merges the target in only where the entry has none of its own, so a sibling `properties` is
  shadowed. This is how the Helm chart schema is spliced in.

Entries are `$ref`s rather than inlined schemas because the payload is rebuilt on every request.
`contentUri` embeds a signature — a hash of the GVK tuples *plus* the bound chart — so it stays
stable while a body is edited but flips the moment a `kind:` or a chart version changes, which is
what forces a re-resolve.

### Document scanning

`scanDocumentsFast` (`packages/core/src/parse.ts`) is the hot path: line-oriented, no YAML parse,
and it matches `apiVersion:`/`kind:` **only at column 0**. That is what distinguishes a real field
from `spec.template.kind`, and it makes block scalars safe for free.

`scanDocumentsAccurate` does a real parse and is reserved for callers that can afford it.
Containing `{{` is **not** the test for a Helm template — external-secrets puts Go expressions
inside quoted values as a supported feature, and `name: {{ .X }}` parses fine as a flow map. Only a
*flow collection whose source starts with `{{`* means the braces are load-bearing YAML. The
expensive parse runs only for texts containing `{{`, and the verdict is cached by content hash in an
`Lru` — copy that shape for anything else that needs the accurate scan on the resolve path.

### Helm chart values (`packages/core/src/helm/`)

Same sync/async split, one level down. `ChartIndex` is built by an asynchronous workspace crawl
(`workspace.findFiles` + watcher in VSCode; a directory walk from `rootUri` in the proxy) and
queried synchronously, because `sourceRef: {name: cilium}` only means something once some *other*
file has been read. `ChartValuesProvider.bindings()` is the sync half; `.content()` is the async
half and is allowed to fetch.

Two facts shape the rest:

- **Neither of a chart's files is enough alone.** Measured: cilium ships a 164-property
  `values.schema.json` with zero descriptions and 926 helm-docs `# --` comments; argo-cd ships no
  schema and 972 comments. Types come from the schema, prose from `values.yaml` comments, and
  `values-schema.ts` merges them. A comment above the *first* entry of a nested block attaches to
  the block, not to that entry's key — missing that loses the first documented key of every section.
- **`required` and `additionalProperties: false` are stripped.** Values legitimately arrive split
  across a release and a ConfigMap, so a fragment missing half of them is normal. This feature adds
  completion and hover only, never diagnostics.

Chart sources, cheapest first: the `helm` CLI's own cache (verified by reading `Chart.yaml` back,
since its filenames carry no repository), an HTTP repository index, an OCI registry with an
anonymous token, or a git checkout — including reading straight off disk when a `GitRepository`
points at the workspace's own remote.

**Two behaviours are dictated by `getInsertTextForProperty` in yaml-language-server, and both bit
once.** A property schema with no `type`, `properties`, `items` or `anyOf` hits `default: return
propertyText` — the bare key, *without the colon* — so leaves get an explicit permissive type array
rather than being left untyped. And every non-required property carrying a `default` is written out
when its parent key is accepted, which turned defaults harvested from `values.yaml` into a 43-line
insertion for one chart; `maxExpandedKeys` caps that per object. When touching either, read
`node_modules/.pnpm/yaml-language-server@*/…/services/yamlCompletion.js` rather than guessing.

Block scalars (ConfigMap `data.values.yaml: |`, ArgoCD's string `values:`) are **not** covered:
`yaml-language-server` does not look inside a string. Doing so needs a separate provider over a
virtual document.

### Completion in VSCode

Providers register with **no trigger characters**. VSCode passes `completionOptions.providerFilter`
when a trigger character fires, so registering letters means only that provider is consulted — an
earlier version did this and silenced completions entirely. The widget is instead opened by
`SuggestAutoTrigger` (250 ms debounce), because VSCode's own automatic path does not fire at these
positions even with `editor.quickSuggestions` fully enabled. `editor.wordBasedSuggestions` is turned
off for `[yaml]` via `configurationDefaults` — word suggestions answer instantly and outrank the
schema fields they duplicate.

### Data pipeline

`packages/core/data/index.json` is generated by `tools/build-index` and **committed**; the VSCode
extension inlines it at bundle time (offline from the first keystroke) and can refresh it at runtime
straight from `raw.githubusercontent.com`, because CRDs appear far more often than releases.
`build-index` hard-fails rather than shipping an index that 404s. `data/templates.json` is
hand-written. Adding a generated data file means touching the generator, core's `exports` map, a
type in `types.ts`, and `packages/vscode/src/bundled-index.ts`.

## Testing

Three layers, and the middle and outer ones exist because guessing failed repeatedly:

1. **Unit** (`packages/core/test`) — resolution, parsing, chart binding, schema merging.
2. **Protocol** (`packages/lsp-proxy/test`) — a real `yaml-language-server` driven over stdio,
   including a Zed-shaped client and an offline test that kills a local HTTP server and restarts the
   proxy against the same cache directory.
3. **Real editor** (`packages/vscode/test/integration`) — a downloaded VSCode with the same
   extensions a user has.

The suggest widget's visibility is not exposed to extensions, so it is **measured by consequence**:
type a character, wait, run `acceptSelectedSuggestion`, and check whether the document changed. See
`typingOpensSuggestWidget` in the integration helpers. Type character by character, not whole
strings — an auto-trigger that fires per keystroke cancels the in-flight server request, and sending
a word at once never reproduces it.

Prefer fixtures copied verbatim from real repositories and charts over invented YAML. The awkward
cases — an omitted `sourceRef.namespace`, a namespace kustomize rewrites afterwards, a
`kind: HelmRelease` inside a kustomize fieldSpec that is not a HelmRelease — are the point.
