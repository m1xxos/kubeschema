import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

import { extract } from 'tar-stream';

import type { ChartArtifacts } from '../values-schema.js';

/** What a chart package tells us about itself. */
export interface ChartPackage extends ChartArtifacts {
  /** Parsed just far enough to confirm identity: the name and version from `Chart.yaml`. */
  name?: string;
  version?: string;
}

/**
 * The three files worth reading out of a chart, from the root chart only.
 *
 * Subchart copies under `charts/` are deliberately skipped: an umbrella chart nests its
 * dependencies' values under a key of its own, so a subchart's `values.yaml` describes a
 * different shape than the one being edited and would silently overwrite the right answer.
 */
const WANTED = new Set(['Chart.yaml', 'values.yaml', 'values.schema.json']);

/**
 * Pull a chart's values files out of a `.tgz`.
 *
 * Charts are small — the ones in play here run 40 KB to 260 KB, with an 863 KB umbrella chart as
 * the worst case — so the whole archive is read rather than range-fetched. Registries do honour
 * `Range`, but the payload is a single gzip stream, so partial fetching buys nothing but the
 * chance of aborting mid-file.
 */
export async function readChartTarball(tarball: Uint8Array): Promise<ChartPackage> {
  const result: ChartPackage = {};
  const tar = extract();

  tar.on('entry', (header, stream, next) => {
    const relative = header.name.slice(header.name.indexOf('/') + 1);

    if (header.type !== 'file' || !WANTED.has(relative)) {
      stream.resume();
      stream.on('end', next);
      return;
    }

    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (relative === 'values.yaml') result.valuesYaml = text;
      else if (relative === 'values.schema.json') result.valuesSchemaJson = text;
      else Object.assign(result, chartMetadata(text));
      next();
    });
  });

  await pipeline(Readable.from(Buffer.from(tarball)), createGunzip(), tar);
  return result;
}

/**
 * Name and version straight off `Chart.yaml`, by line rather than by YAML parse.
 *
 * This runs only to confirm that a cached file really is the chart being asked for, so it needs to
 * be cheap and unable to throw. Both fields are top-level scalars in every chart there is.
 */
function chartMetadata(chartYaml: string): { name?: string; version?: string } {
  const metadata: { name?: string; version?: string } = {};

  for (const line of chartYaml.split('\n')) {
    if (metadata.name === undefined && line.startsWith('name:')) {
      metadata.name = unquote(line.slice(5));
    } else if (metadata.version === undefined && line.startsWith('version:')) {
      metadata.version = unquote(line.slice(8));
    }
  }

  return metadata;
}

function unquote(value: string): string | undefined {
  const trimmed = value.trim().replace(/^["']|["']$/g, '');
  return trimmed === '' ? undefined : trimmed;
}
