<img src="packages/vscode/icon.png" width="84" alt="">

# Kubeschema

Kubernetes YAML completion and validation for **VS Code and Zed**. Type `apiVersion` and `kind` to choose a schema. Change either field and suggestions follow. No cluster connection or per-file schema comments required.

[Download v0.1.0](https://github.com/m1xxos/kubeschema/releases/tag/v0.1.0) · [Helm guide](docs/helm.md) · [Changelog](CHANGELOG.md)

![Illustrated example of replicas validation and HelmRelease completion in one YAML file](docs/demo.gif)

## Try it in a minute

Open a YAML file and paste the following documents. Both resources are called `Kustomization`. The first takes a top-level `resources` list. The second uses a Flux `spec`. Try completion at each level, then change the second document's API version and watch the diagnostics update.

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - deployment.yaml
---
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: web
spec:
  interval: 5m
  path: ./web
  sourceRef:
    kind: GitRepository
    name: apps
```

## Install

### VS Code

Install [YAML by Red Hat](https://marketplace.visualstudio.com/items?itemName=redhat.vscode-yaml). Download the VSIX from [Releases](https://github.com/m1xxos/kubeschema/releases) and run **Extensions: Install from VSIX…** or use the CLI.

```sh
code --install-extension redhat.vscode-yaml
code --install-extension kubeschema-0.1.0.vsix
```

Open a trusted workspace. Search the Command Palette for **Kubeschema** to inspect the active schema, insert a resource, diagnose completion, report workspace coverage or refresh the schema index.

### Zed

Download and extract `kubeschema-zed-0.1.0.tar.gz` to a permanent directory. The archive includes the language server and its dependencies. Use Node.js 20.11+ and a Rust toolchain with the `wasm32-wasip2` target for Zed's development extension build.

1. Merge the extracted `settings.example.json` into Zed settings. Replace both placeholders with absolute paths to Node (`which node`) and the extracted server script. Keep `--stdio`.
2. Run **zed: install dev extension** and select the extracted `extension` directory.
3. Reopen your YAML file. Keep only one YAML server active to avoid duplicate diagnostics. Kubeschema wraps yaml-language-server and retains formatting and folding.

See the [Zed guide](extensions/zed/README.md) for settings, code actions and troubleshooting.

## Working with charts

Kubeschema offers chart-specific keys and hover documentation inside Flux HelmRelease values, Argo CD Application values and linked values files. For a local chart, add this comment to the values file.

```yaml
# kubeschema: chart=./charts/demo
```

Values can be split across files, so chart hints provide completion and hover only. The surrounding resource still gets validation. Open the chart on Artifact Hub from the VS Code command palette or Zed code actions.

## Configuration and troubleshooting

| Symptom | What to check |
| --- | --- |
| Missing suggestions | Confirm YAML language mode and the exact API version. Try manual completion. In VS Code run the completion diagnostic command. |
| Unknown CRD | In VS Code refresh the index or set `kubeschema.schemas` with a `group/version/Kind` key and a JSON Schema URL. Core resources use keys such as `/v1/Pod`. |
| Duplicate messages | Check existing schema associations and other YAML providers. In Zed disable the separate yaml-language-server for YAML. |
| Unwanted popups | Set `kubeschema.autoSuggest` to false in VS Code. Restore word suggestions with `"[yaml]": { "editor.wordBasedSuggestions": "on" }`. |
| Templates or generated files | Use `kubeschema.ignore` globs to skip paths. Go templates are skipped by default. |

The bundled index points to [Kubernetes schemas](https://github.com/yannh/kubernetes-json-schema), [CRDs-catalog](https://github.com/datreeio/CRDs-catalog) and [SchemaStore](https://www.schemastore.org/). First use needs network access for remote schemas and charts. Zed's proxy reuses cached schemas offline. A successful lookup means a schema was found in the index. It does not guarantee a successful download or acceptance by your cluster.

## Development

Use Node.js 20.11+ and the pinned pnpm version through Corepack.

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm build
corepack pnpm typecheck
corepack pnpm test
corepack pnpm test:integration
corepack pnpm zed:build
corepack pnpm zed:check
corepack pnpm coverage -- --dir /path/to/manifests
```

The integration suite opens a separate VS Code instance. For Docker use `corepack pnpm test:integration:headless`. See [release instructions](docs/release.md) for packaging.

[MIT](LICENSE)
