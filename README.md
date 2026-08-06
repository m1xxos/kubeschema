# kubeschema

Schema-driven completion and validation for Kubernetes YAML — **including CRDs** — with the schema
picked from what you are writing, not from the file's path.

No `# yaml-language-server: $schema=…` modeline. No `yaml.schemas` glob table to maintain.

```yaml
apiVersion: cilium.io/v2alpha1
kind: CiliumL2AnnouncementPolicy   # ← completion and validation switch on here
spec:
  nodeSelector:
    matchExpressions:
    - key: node-role.kubernetes.io/control-plane
      operator: DoesNotExist
```

## Why not the existing options

| | limitation |
|---|---|
| `# yaml-language-server:` modeline | one line per file, by hand, forever |
| `yaml.schemas` globs | keyed by path, but the schema depends on `apiVersion`+`kind` — a repo with both `kustomize.config.k8s.io/v1beta1 Kustomization` and `kustomize.toolkit.fluxcd.io/v1 Kustomization` cannot be expressed |
| `vscode-kubernetes-tools` | no CRD catalog |
| `yaml.schemas: {kubernetes: "*.yaml"}` | redhat.vscode-yaml's built-in auto-detect drops every core `v1` resource (it requires a `/` in `apiVersion`), misses `CustomResourceDefinition`, and emits a 404 diagnostic for any group it does not know |

## How it works

Both editors end up speaking the same protocol to `yaml-language-server`, so schema resolution is
literally the same code in each:

| direction | message | payload → reply |
|---|---|---|
| client → server | notification `yaml/registerCustomSchemaRequest` | — |
| server → client | request `custom/schema/request` | document URI → schema URI |
| server → client | request `custom/schema/content` | schema URI → JSON text |

In VSCode that protocol is reached through `redhat.vscode-yaml`'s `registerContributor` API; in Zed
(and Neovim, and Helix) through a small proxy that wraps the real language server.

Multi-document files work because the reply is a `schemaSequence` — one schema per `---` section:

```json
{ "schemaSequence": [
    { "$ref": "…/_definitions.json#/definitions/io.k8s.api.apps.v1.Deployment" },
    { "$ref": "…/CRDs-catalog/main/helm.toolkit.fluxcd.io/helmrelease_v2.json" },
    true
] }
```

## What it changes in your editor

Two things, both overridable, both worth knowing about.

**`editor.wordBasedSuggestions` is turned off for `[yaml]`.** VSCode's word-based provider offers
words scraped from open files, answers instantly while a language server takes a round trip, and
outranks the schema fields it duplicates — so typing `cha` in a HelmRelease offered `chart:`, a
quoted value and a URL from another tab instead of `chartRef`. A document with a schema has better
answers than words copied from elsewhere in itself.

The cost lands on YAML files with *no* schema, where word suggestions were the only completion
available. Ansible is unaffected — those files carry the `ansible` language id, not `yaml`. To get
words back:

```jsonc
"[yaml]": { "editor.wordBasedSuggestions": "on" }
```

**The suggestion list is opened while you type a key**, because VSCode's own automatic path does
not fire for these positions even with `editor.quickSuggestions` fully enabled: the suggestions
exist and Ctrl+Space shows them, but typing does not. Turn it off with
`"kubeschema.autoSuggest": false`.

## Helm chart values

Inside a HelmRelease, `spec.values` is `x-kubernetes-preserve-unknown-fields` — the CRD says
"anything goes", so the editor has nothing to offer at exactly the point where the hard decisions
get made. kubeschema works out which chart those values belong to, fetches it, and splices its
schema in beside the resource's own.

Where values are recognised:

| Shape | Where the chart comes from |
|---|---|
| Flux `HelmRelease` → `spec.values` | `spec.chart.spec.sourceRef` or `spec.chartRef`, resolved against the HelmRepository / OCIRepository / GitRepository in your workspace |
| ArgoCD `Application` → `spec.source.helm.valuesObject` (and `spec.sources[i]`) | `repoURL` and `chart`, stated inline |
| A bare values file | whatever references it — a kustomize `configMapGenerator` plus a `valuesFrom` entry — or a comment, below |

Nothing inside `traefik-values.yaml` says "traefik", so that last case is resolved by crawling the
workspace and following the same two hops kustomize does. When there is no such trail, say so
outright in the file:

```yaml
# kubeschema: chart=cilium version=1.18.6 repo=https://helm.cilium.io/
# kubeschema: chart=oci://ghcr.io/grafana/helm-charts/grafana-operator version=5.22.2
# kubeschema: chart=./charts/demo
```

or in settings, by glob:

```jsonc
"kubeschema.helm.values": {
  "clusters/**/cilium-values.yaml": "https://helm.cilium.io/#cilium:1.18.6"
}
```

**Types come from `values.schema.json`, descriptions come from `values.yaml`, and both are needed.**
Of nine widely used charts that ship a schema, only about four put any `description` in it —
cilium's 170 KB schema has none at all — while the same charts carry hundreds of helm-docs `# --`
comments. Charts that ship no schema (argo-cd, ingress-nginx, longhorn) are the reverse. Merging
the two takes documentation coverage from roughly a quarter of charts to over four fifths. Below
helm-docs comments there are two more tiers: a plain comment block above a key, and a note trailing
the value (`metricsIp: "" # defaults to ipBind`), which for a good number of keys is the only text
a chart has.

Accepting a key writes the chart's defaults with it, which is what makes `ingress` arrive with its
five fields filled in. Past a point that stops being a favour — seaweedfs's `sftp` has forty-three
— so `kubeschema.helm.maxExpandedKeys` (default 12) caps it, and `0` always inserts just the key.

Charts are looked for in the `helm` CLI's own download cache first (instant, and works with no
network), then fetched from the repository index, an OCI registry, or a git checkout, and cached on
disk. `spec.ref.semver` ranges are resolved against the registry's tag list, the same way Flux
would.

**No new diagnostics.** `required` and `additionalProperties: false` are stripped from the chart's
schema before it is applied: values legitimately arrive split across a release and a ConfigMap, so
a fragment missing half of them is normal rather than broken. Completion and hover only.

Three commands: `Kubeschema: Open the Chart's values.yaml Side by Side` puts the published file next
to what you are editing, `Kubeschema: Show Helm Chart Values for Current File` reports which chart
was bound and what it knows, and `Kubeschema: Refetch the Helm Chart for Current File` drops it from
the cache. Turn the whole thing off with `"kubeschema.helm.enable": false`.

## Schema sources

- **CRDs** — [datreeio/CRDs-catalog](https://github.com/datreeio/CRDs-catalog): 3896 schemas across
  576 API groups.
- **Core Kubernetes** — [yannh/kubernetes-json-schema](https://github.com/yannh/kubernetes-json-schema),
  read from `_definitions.json` (221 GVKs in one file, and unlike the per-kind tree it actually
  contains `CustomResourceDefinition`).
- **Extras** — a small curated overlay for kinds in neither catalog, currently kustomize's own
  `Kustomization`/`Component` via SchemaStore.
- **User overrides** — keyed by `group/version/Kind`, highest precedence.

## Layout

```
packages/core        resolution: document scanning, schema index, templates — no editor deps
packages/vscode      the .vsix
packages/lsp-proxy   yaml-language-server wrapper for Zed / Neovim / Helix
extensions/zed       Zed extension (Rust/WASM) that launches the proxy
tools/build-index    regenerates packages/core/data/index.json
tools/coverage       reports what fraction of a real repo resolves
```

## Development

Requires Node ≥ 20. pnpm comes from corepack and is pinned in `package.json`.

```bash
corepack pnpm install
corepack pnpm test          # unit tests + the proxy's end-to-end suite
corepack pnpm typecheck
corepack pnpm build:index   # refresh data/index.json from upstream catalogs
corepack pnpm coverage -- --dir ~/some/manifests   # how much of a repo resolves

corepack pnpm test:integration            # real VSCode — opens a window and takes focus
corepack pnpm test:integration:headless   # the same suite inside a container, via Xvfb
```

`coverage` is the honest measure of whether this thing works. Against a real Flux homelab:

```
files: 275   fully-templated files skipped: 67
documents: 292   of which  empty: 1   go-template: 3   not a resource: 21
resolved: 264/267 k8s documents (98.9%)
by source: extra 45, core 97, crd 122
```

## Status

- [x] **M0** — workspace, schema index, coverage tool
- [x] **M1** — VSCode extension
- [x] **M2** — LSP proxy
- [x] **M3** — Zed extension (compiles to wasm; not yet exercised inside Zed)
- [x] **M4** — resource templates
- [x] **M5** — on-disk cache, offline, `kind:`/`apiVersion:` completion
- [x] **M8** — Helm chart values completion and documentation
- [ ] **M6/M7** — performance pass, publishing

## License

MIT
