# Kubeschema

Schema-driven completion and validation for Kubernetes YAML — including CRDs — with the schema picked from the document's `apiVersion` and `kind` rather than the file path.

No `# yaml-language-server: $schema=…` modeline. No `yaml.schemas` glob table.

See the [repository README](https://github.com/m1xxos/kubeschema) for how it works.

## Quick start

Install YAML by Red Hat and open a trusted workspace. Start a YAML document with the following lines, then request completion under spec.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: example
spec:
  replicas: 2
```

Change replicas to a word to try validation. Separate resources with `---` to use multiple schemas in one file. Search for Kubeschema in the Command Palette to insert resource templates, inspect the selected schema or explore Helm chart values.

Remote schema and chart downloads require network access. Set `kubeschema.autoSuggest` to false for manual completion. To restore word suggestions set `"[yaml]": { "editor.wordBasedSuggestions": "on" }` in settings.
