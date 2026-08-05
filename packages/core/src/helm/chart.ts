/**
 * Where a chart's artifacts live.
 *
 * Four shapes rather than one URL, because the four ways of publishing a Helm chart need genuinely
 * different fetches: an index lookup, an OCI token dance, a git checkout, and a plain directory.
 * Keeping them apart here means {@link chartKey} can produce a stable identity without any of the
 * fetch code having to guess what kind of reference it is holding.
 */
export type ChartLocation =
  | { type: 'http'; repoUrl: string; chart: string; version?: string }
  | { type: 'oci'; ref: string; version?: string }
  | { type: 'git'; url: string; ref?: string; path: string }
  | { type: 'local'; path: string };

/** A `sourceRef`/`chartRef` before the workspace index has resolved it to a URL. */
export interface SourceRef {
  kind: string;
  name: string;
  namespace?: string;
}

/**
 * One place in a document where chart values are written, and which chart they belong to.
 *
 * `location` is set when the document alone says everything (ArgoCD puts the repo URL inline).
 * `pending` is set when a name has to be looked up across files, which is every Flux HelmRelease.
 */
export interface ValuesSite {
  /**
   * Path from the document root to the values object; empty for a bare values file.
   *
   * Numeric segments are array indices and stay numbers, because the schema wrapper built around
   * this path has to turn them into tuple `items` rather than a property name.
   */
  valuesPath: (string | number)[];
  location?: ChartLocation;
  pending?: {
    sourceRef: SourceRef;
    /** Chart name, or a path inside the source for git-backed charts. */
    chart?: string;
    version?: string;
  };
}

/**
 * Stable identity for a chart, used as a cache key and inside the `kubeschema://` content URI.
 *
 * It must change when the chart or its version changes and must not change for anything else —
 * the content URI embeds it, and the language server caches `$ref` targets by URI.
 */
export function chartKey(location: ChartLocation): string {
  switch (location.type) {
    case 'http':
      return `http|${trimSlash(location.repoUrl)}|${location.chart}|${location.version ?? '*'}`;
    case 'oci':
      return `oci|${trimSlash(location.ref)}|${location.version ?? '*'}`;
    case 'git':
      return `git|${trimSlash(location.url)}|${location.ref ?? 'HEAD'}|${trimPath(location.path)}`;
    case 'local':
      return `local|${trimPath(location.path)}`;
  }
}

/** Short label for the status bar and the code lens, e.g. `cilium 1.18.6`. */
export function chartLabel(location: ChartLocation): string {
  switch (location.type) {
    case 'http':
      return location.version ? `${location.chart} ${location.version}` : location.chart;
    case 'oci': {
      const name = trimSlash(location.ref).split('/').pop() ?? location.ref;
      return location.version ? `${name} ${location.version}` : name;
    }
    case 'git':
    case 'local':
      return trimPath(location.path).split('/').pop() || 'chart';
  }
}

/** True when the version is a single point, not a range Flux has to resolve at reconcile time. */
export function isExactVersion(version: string | undefined): version is string {
  return version !== undefined && /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version);
}

function trimSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function trimPath(value: string): string {
  return value.replace(/^\.\//, '').replace(/\/+$/, '');
}
