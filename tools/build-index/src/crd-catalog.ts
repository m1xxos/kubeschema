import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

import { extract } from 'tar-stream';

export interface CatalogResult {
  /** group -> lowercased kind -> { k: CamelCase kind, v: versions }. */
  groups: Record<string, Record<string, { k: string; v: string[] }>>;
  schemaCount: number;
  /** `group/kind_version` entries whose casing had to be guessed. */
  casingMisses: string[];
}

/** `<group>/<kindlower>_<version>.json` — the catalog's entire naming convention. */
const ENTRY_RE = /^([^/]+)\/([a-z0-9.-]+)_([a-z0-9]+)\.json$/;

/**
 * Recovering a kind's real CamelCase is guesswork: CRDs-catalog schemas have no `title`, no
 * top-level `required` and no `kind` const, and every filename is lowercased. The only in-band
 * signal is prose that happens to spell the kind out — `ExternalSecret is the Schema for …`,
 * `A CertificateRequest is used to …`, or a `$ref`/description deeper in the file.
 *
 * Casing is cosmetic, not load-bearing: {@link SchemaIndex} keys lookups by lowercased kind, so a
 * wrong guess degrades a completion label, never schema resolution.
 */
const WORD_RE = /[A-Za-z][A-Za-z0-9]*/g;

/**
 * Read every schema out of the CRDs-catalog tarball in one request.
 *
 * The catalog holds ~4200 schemas; fetching them individually would be ~4200 HTTP round trips
 * and would trip GitHub's rate limit long before finishing.
 */
export async function collectCatalogKinds(
  tarballUrl: string,
  casingFallback: Record<string, string>,
): Promise<CatalogResult> {
  const response = await fetch(tarballUrl, {
    headers: { 'User-Agent': 'kubeschema-build-index' },
    signal: AbortSignal.timeout(300_000),
  });
  if (!response.ok || !response.body) {
    throw new Error(`GET ${tarballUrl} -> ${response.status} ${response.statusText}`);
  }

  const groups: CatalogResult['groups'] = {};
  const casingMisses: string[] = [];
  let schemaCount = 0;

  const tar = extract();

  tar.on('entry', (header, stream, next) => {
    // Strip the `CRDs-catalog-main/` prefix the tarball adds.
    const path = header.name.slice(header.name.indexOf('/') + 1);
    const match = header.type === 'file' ? ENTRY_RE.exec(path) : null;

    if (!match) {
      stream.resume();
      stream.on('end', next);
      return;
    }

    const [, group, kindLower, version] = match as unknown as [string, string, string, string];

    readAll(stream)
      .then((body) => {
        schemaCount++;

        const bucket = (groups[group] ??= {});
        const existing = bucket[kindLower];

        if (existing) {
          if (!existing.v.includes(version)) existing.v.push(version);
          return;
        }

        const { kind, guessed } = recoverKind(body, kindLower, group, casingFallback);
        if (guessed) casingMisses.push(`${group}/${kindLower} -> ${kind}`);
        bucket[kindLower] = { k: kind, v: [version] };
      })
      .then(next, next);
  });

  await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), createGunzip(), tar);

  for (const kinds of Object.values(groups)) {
    for (const entry of Object.values(kinds)) entry.v.sort();
  }

  return { groups, schemaCount, casingMisses };
}

function recoverKind(
  body: string,
  kindLower: string,
  group: string,
  fallback: Record<string, string>,
): { kind: string; guessed: boolean } {
  const curated = fallback[`${group}/${kindLower}`] ?? fallback[kindLower];
  if (curated) return { kind: curated, guessed: false };

  let description: string | undefined;
  try {
    description = (JSON.parse(body) as { description?: string }).description;
  } catch {
    // Malformed schema; fall back to scanning the raw text.
  }

  // The top-level description is the highest-signal place the kind gets spelled out, so try it
  // alone before scanning the whole file, where a stray lowercase mention could win.
  const fromDescription = description ? findCasing(description, kindLower) : undefined;
  if (fromDescription) return { kind: fromDescription, guessed: false };

  const fromBody = findCasing(body, kindLower);
  if (fromBody) return { kind: fromBody, guessed: false };

  return { kind: naiveCasing(kindLower), guessed: true };
}

/**
 * Find how `kindLower` is actually spelled in some prose, ignoring all-lowercase mentions
 * (which come from URLs, plural resource names and JSON keys rather than the kind itself).
 * When several spellings appear, the most frequent wins.
 */
function findCasing(text: string, kindLower: string): string | undefined {
  const counts = new Map<string, number>();

  for (const match of text.matchAll(WORD_RE)) {
    const word = match[0];
    if (word.length !== kindLower.length || word === kindLower) continue;
    if (word.toLowerCase() !== kindLower) continue;
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }

  let best: string | undefined;
  let bestCount = 0;
  for (const [word, count] of counts) {
    if (count > bestCount) {
      best = word;
      bestCount = count;
    }
  }
  return best;
}

/** Last resort: capitalise the first letter and leave the rest alone. */
function naiveCasing(kindLower: string): string {
  return kindLower.charAt(0).toUpperCase() + kindLower.slice(1);
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}
