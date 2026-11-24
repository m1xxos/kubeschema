import { docAtLine, scanDocumentsFast } from '../parse.js';
import { chartKey, chartLabel, type ChartLocation } from './chart.js';
import type { ChartValuesProvider } from './values-provider.js';

export function chartsAtLine(charts: ChartValuesProvider, uri: string, text: string, line: number) {
  const doc = docAtLine(scanDocumentsFast(text), line);
  const unique = new Map<string, ChartLocation>();
  for (const binding of charts.bindings(uri, text)) {
    if (binding.docIndex === doc?.index) unique.set(chartKey(binding.location), binding.location);
  }
  return [...unique.values()];
}

interface HubPackage {
  name: string;
  normalized_name: string;
  repository: { name: string; url: string };
}

/** Look up the registered repository slug only when the user opens the chart. */
export async function artifactHubUrl(location: ChartLocation): Promise<string> {
  const name = location.type === 'http' ? location.chart
    : location.type === 'oci' ? location.ref.replace(/\/+$/, '').split('/').pop()!
    : chartLabel(location);
  const query = new URLSearchParams({ kind: '0', ts_query_web: name });
  const fallback = 'https://artifacthub.io/packages/search?' + query;
  if (location.type !== 'http' && location.type !== 'oci') return fallback;

  const repo = (location.type === 'http' ? location.repoUrl : location.ref).replace(/\/+$/, '');
  try {
    const response = await fetch('https://artifacthub.io/api/v1/packages/search?' + query + '&limit=60', {
      signal: AbortSignal.timeout(4000),
    });
    if (response.ok) {
      const { packages } = await response.json() as { packages: HubPackage[] };
      const match = packages.find((pkg) => pkg.name === name && pkg.repository.url.replace(/\/+$/, '') === repo);
      if (match) {
        return 'https://artifacthub.io/packages/helm/' + encodeURIComponent(match.repository.name)
          + '/' + encodeURIComponent(match.normalized_name);
      }
    }
  } catch {
    // The browser can still search when the extension host cannot reach the API.
  }
  return fallback;
}
