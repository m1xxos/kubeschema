# Helm chart values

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
