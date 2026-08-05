/**
 * Pull one chart's versions out of a Helm repository index.
 *
 * `index.yaml` is the only way to turn a chart name and version into a download URL for a classic
 * HTTP repository, and it is big: 1.6 MB for cilium, 3.3 MB for VictoriaMetrics, 3.9 MB for
 * grafana. Parsing that as YAML to read four lines is the kind of cost that shows up as a stalled
 * editor, so this walks the text instead.
 *
 * The scan relies only on indentation, which `helm repo index` and every registry that mimics it
 * emit consistently: entries live two spaces in under `entries:`, and each version is a `- ` item
 * four spaces in.
 */
export function versionsFor(indexYaml: string, chart: string): Map<string, string> {
  const versions = new Map<string, string>();
  const lines = indexYaml.split('\n');

  let inEntries = false;
  let inChart = false;
  let pendingUrl: string | undefined;
  let pendingVersion: string | undefined;
  let expectingUrl = false;

  const flush = (): void => {
    if (pendingVersion && pendingUrl) versions.set(pendingVersion, pendingUrl);
    pendingVersion = undefined;
    pendingUrl = undefined;
  };

  for (const raw of lines) {
    const line = raw.replace(/\r$/, '');

    if (!inEntries) {
      if (line === 'entries:') inEntries = true;
      continue;
    }

    // A key at exactly two spaces starts a chart's block and ends the previous one. The `- `
    // exclusion matters: a version entry opens with `  - annotations:`, which otherwise reads as
    // the start of a chart named `- annotations` and silently ends the block being scanned.
    const chartKey = /^ {2}(?!- )([^\s:][^:]*):\s*$/.exec(line);
    if (chartKey) {
      flush();
      inChart = chartKey[1]!.trim() === chart;
      expectingUrl = false;
      continue;
    }
    if (!inChart) continue;

    // A top-level key would mean `entries:` is over.
    if (/^[^\s]/.test(line) && line.trim() !== '') break;

    if (/^ {2}- /.test(line)) {
      flush();
      expectingUrl = false;
    }

    const body = line.replace(/^ {2}- /, '    ');

    if (/^ {4}urls:\s*$/.test(body)) {
      expectingUrl = true;
      continue;
    }
    if (expectingUrl) {
      const url = /^ {4}- (.+)$/.exec(body);
      if (url) {
        pendingUrl ??= url[1]!.trim().replace(/^["']|["']$/g, '');
        continue;
      }
      expectingUrl = false;
    }

    const version = /^ {4}version:\s*(.+)$/.exec(body);
    if (version) pendingVersion = version[1]!.trim().replace(/^["']|["']$/g, '');
  }

  flush();
  return versions;
}

/** Resolve a possibly relative `urls:` entry against the repository it came from. */
export function absoluteChartUrl(repoUrl: string, url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  return `${repoUrl.replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}`;
}
