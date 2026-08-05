import { isMap, isSeq, parseAllDocuments, type Document } from 'yaml';

import type { ChartLocation, SourceRef, ValuesSite } from './chart.js';

/** What one sub-document contributes: where its values are, and whose values they are. */
export interface DocumentValues {
  /** Sub-document ordinal, matching `DocInfo.index`. */
  docIndex: number;
  /** The resource's own namespace — what an omitted `sourceRef.namespace` inherits. */
  namespace?: string;
  sites: ValuesSite[];
  /** `spec.valuesFrom[].name` — the link from a release to a generated ConfigMap. */
  valuesFrom: string[];
}

/**
 * Cheap pre-filter, so the accurate parse only runs for files that could possibly matter.
 *
 * Deliberately matched against the whole text rather than per line: a `kind:` for these resources
 * is always at column 0, but the check is a substring search either way and this keeps it to one
 * pass. False positives are fine — {@link scanValuesSites} settles it properly.
 */
export function mayHaveChartValues(text: string): boolean {
  return text.includes('HelmRelease') || text.includes('Application') || text.includes('kubeschema:');
}

/**
 * Find every place in a YAML text where Helm values are written as a real YAML object.
 *
 * Block scalars are out of scope here on purpose: `data.values.yaml: |` in a ConfigMap is a
 * string as far as the language server is concerned, and no schema can reach inside it.
 *
 * A top-level `kind:` is the only thing trusted. `kind: HelmRelease` also occurs inside kustomize
 * `nameReference` fieldSpecs, inside kro `ResourceGraphDefinition` templates and inside the Flux
 * CRD bundle, and none of those are HelmReleases — reading the document root rather than grepping
 * is what tells them apart.
 */
export function scanValuesSites(text: string): DocumentValues[] {
  let parsed;
  try {
    parsed = parseAllDocuments(text, { logLevel: 'silent', keepSourceTokens: false });
  } catch {
    return [];
  }

  const results: DocumentValues[] = [];

  for (let index = 0; index < parsed.length; index++) {
    const entry = documentValues(parsed[index]!, index);
    if (entry) results.push(entry);
  }

  return results;
}

/**
 * The single-document form, for callers that have already parsed the file.
 *
 * The workspace index parses every YAML file it crawls anyway; handing it this entry point keeps
 * a second full parse of the same text off the table.
 */
export function documentValues(doc: Document.Parsed, docIndex: number): DocumentValues | undefined {
  if (!isMap(doc.contents)) return undefined;

  const sites = sitesFor(doc);
  if (sites.length === 0) return undefined;

  return {
    docIndex,
    namespace: str(doc.getIn(['metadata', 'namespace'])),
    sites,
    valuesFrom: valuesFromNames(doc),
  };
}

function valuesFromNames(doc: Document.Parsed): string[] {
  const entries = doc.getIn(['spec', 'valuesFrom']);
  if (!isSeq(entries)) return [];

  const names: string[] = [];
  for (const entry of entries.items) {
    if (!isMap(entry)) continue;
    const name = str(entry.get('name'));
    if (name) names.push(name);
  }
  return names;
}

/**
 * An explicit `# kubeschema: chart=… version=… repo=…` override.
 *
 * The escape hatch for what cannot be derived: a values file nobody references, a chart served
 * from somewhere the workspace does not describe. It applies to the whole file, which is why a
 * file holding two releases of different charts cannot use it — those are derivable anyway.
 */
export function parseChartDirective(text: string, uri?: string): ChartLocation | undefined {
  const match = /^#\s*kubeschema:\s*(.+)$/m.exec(text);
  if (!match) return undefined;

  const fields: Record<string, string> = {};
  for (const pair of match[1]!.trim().split(/\s+/)) {
    const eq = pair.indexOf('=');
    if (eq > 0) fields[pair.slice(0, eq)] = pair.slice(eq + 1);
  }

  const chart = fields.chart;
  if (!chart) return undefined;

  if (chart.startsWith('oci://')) return { type: 'oci', ref: chart, version: fields.version };
  if (fields.repo) return { type: 'http', repoUrl: fields.repo, chart, version: fields.version };

  // A path rather than a name: a chart vendored in the repository, read straight off disk.
  if (chart.startsWith('.') || chart.startsWith('/')) {
    const path = chart.startsWith('/') ? chart : resolveSibling(uri, chart);
    return path ? { type: 'local', path } : undefined;
  }

  return undefined;
}

/** Resolve a relative chart path against the directory of the file that named it. */
function resolveSibling(uri: string | undefined, relative: string): string | undefined {
  if (!uri) return undefined;

  const path = uri.startsWith('file://') ? decodeURIComponent(uri.slice('file://'.length)) : uri;
  const slash = path.lastIndexOf('/');
  if (slash === -1) return undefined;

  const segments = path.slice(0, slash).split('/');
  for (const segment of relative.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return segments.join('/');
}

function sitesFor(doc: Document.Parsed): ValuesSite[] {
  const apiVersion = str(doc.get('apiVersion'));
  const kind = str(doc.get('kind'));
  if (!apiVersion || !kind) return [];

  if (kind === 'HelmRelease' && apiVersion.startsWith('helm.toolkit.fluxcd.io/')) {
    return helmReleaseSite(doc);
  }
  if (kind === 'Application' && apiVersion.startsWith('argoproj.io/')) {
    return applicationSites(doc);
  }
  return [];
}

/**
 * Flux: either `spec.chart.spec` (a name plus a `sourceRef`) or `spec.chartRef` (a pointer at an
 * OCIRepository or HelmChart that carries the URL itself). Both need the workspace index.
 */
function helmReleaseSite(doc: Document.Parsed): ValuesSite[] {
  const valuesPath = ['spec', 'values'];

  const sourceRef = refAt(doc, ['spec', 'chart', 'spec', 'sourceRef']);
  if (sourceRef) {
    return [
      {
        valuesPath,
        pending: {
          sourceRef,
          chart: str(doc.getIn(['spec', 'chart', 'spec', 'chart'])),
          version: str(doc.getIn(['spec', 'chart', 'spec', 'version'])),
        },
      },
    ];
  }

  const chartRef = refAt(doc, ['spec', 'chartRef']);
  return chartRef ? [{ valuesPath, pending: { sourceRef: chartRef } }] : [];
}

/**
 * ArgoCD states the repository inline, so no workspace lookup is needed.
 *
 * Only `valuesObject` is handled — `spec.source.helm.values` is a string, and reaching inside it
 * needs the block-scalar machinery this module deliberately stays out of.
 */
function applicationSites(doc: Document.Parsed): ValuesSite[] {
  const single = sourceAt(doc, ['spec', 'source'], ['spec', 'source', 'helm', 'valuesObject']);
  if (single) return [single];

  const sources = doc.getIn(['spec', 'sources']);
  if (!isSeq(sources)) return [];

  const sites: ValuesSite[] = [];
  for (let i = 0; i < sources.items.length; i++) {
    const site = sourceAt(
      doc,
      ['spec', 'sources', i],
      ['spec', 'sources', i, 'helm', 'valuesObject'],
    );
    if (site) sites.push(site);
  }
  return sites;
}

function sourceAt(
  doc: Document.Parsed,
  sourcePath: (string | number)[],
  valuesPath: (string | number)[],
): ValuesSite | undefined {
  const chart = str(doc.getIn([...sourcePath, 'chart']));
  const repoUrl = str(doc.getIn([...sourcePath, 'repoURL']));
  if (!chart || !repoUrl) return undefined;

  const version = str(doc.getIn([...sourcePath, 'targetRevision']));
  const location: ChartLocation = repoUrl.startsWith('oci://')
    ? { type: 'oci', ref: `${repoUrl.replace(/\/+$/, '')}/${chart}`, version }
    : { type: 'http', repoUrl, chart, version };

  return { valuesPath, location };
}

function refAt(doc: Document.Parsed, path: string[]): SourceRef | undefined {
  const node = doc.getIn(path);
  if (!isMap(node)) return undefined;

  const kind = str(node.get('kind'));
  const name = str(node.get('name'));
  if (!kind || !name) return undefined;

  return { kind, name, namespace: str(node.get('namespace')) };
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}
