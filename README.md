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
corepack pnpm test          # unit tests
corepack pnpm typecheck
corepack pnpm build:index   # refresh data/index.json from upstream catalogs
corepack pnpm coverage -- --dir ~/some/manifests   # how much of a repo resolves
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
- [ ] **M1** — VSCode extension
- [ ] **M2** — LSP proxy
- [ ] **M3** — Zed extension
- [ ] **M4** — resource templates
- [ ] **M5** — on-disk cache, offline, `kind:`/`apiVersion:` completion
- [ ] **M6/M7** — performance pass, publishing

## License

MIT
