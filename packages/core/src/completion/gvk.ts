import { docAtLine, scanDocumentsFast } from '../parse.js';
import { apiVersionOf, type SchemaIndex } from '../schema-index.js';
import type { GVK } from '../types.js';

export interface GvkCompletion {
  /** Text inserted at the cursor. */
  value: string;
  /** What to show, when it should differ from the value. */
  label: string;
  /** Disambiguates same-named kinds; shown next to the label. */
  detail?: string;
  /**
   * The partner line to write at the same time.
   *
   * Picking `HelmRelease` is only half a resource — `apiVersion` has to match, and having to
   * remember `helm.toolkit.fluxcd.io/v2` defeats the point of the suggestion.
   */
  companion?: { key: 'apiVersion' | 'kind'; value: string };
}

export interface GvkCompletionRequest {
  text: string;
  /** 0-based cursor line. */
  line: number;
  /** Text of that line up to the cursor. */
  linePrefix: string;
}

const KIND_LINE = /^kind:\s*(\S*)$/;
const API_VERSION_LINE = /^apiVersion:\s*(\S*)$/;

/**
 * Completions for the two fields that decide everything else.
 *
 * These are the fields the schema itself cannot help with: until both exist no schema applies, so
 * the values have to come from the index. Each suggestion also carries its partner, which is what
 * turns "I know I want an ExternalSecret" into a resource header without a trip to the docs.
 */
export function completeGvk(index: SchemaIndex, request: GvkCompletionRequest): GvkCompletion[] {
  if (KIND_LINE.test(request.linePrefix)) return completeKind(index, request);
  if (API_VERSION_LINE.test(request.linePrefix)) return completeApiVersion(index, request);
  return [];
}

function completeKind(index: SchemaIndex, request: GvkCompletionRequest): GvkCompletion[] {
  const known = siblingValue(request, 'apiVersion');

  // With an apiVersion already written, only kinds from that group can be right.
  if (known) {
    return index
      .allKinds()
      .filter((entry) => entry.apiVersions.includes(known))
      .map((entry) => ({ value: entry.kind, label: entry.kind, detail: known }));
  }

  const completions: GvkCompletion[] = [];

  for (const entry of index.allKinds()) {
    for (const apiVersion of entry.apiVersions) {
      completions.push({
        value: entry.kind,
        label: entry.kind,
        // Two different Kustomizations exist, and the group is the only thing telling them apart.
        detail: apiVersion,
        companion: { key: 'apiVersion', value: apiVersion },
      });
    }
  }

  return completions;
}

function completeApiVersion(index: SchemaIndex, request: GvkCompletionRequest): GvkCompletion[] {
  const kind = siblingValue(request, 'kind');

  if (kind) {
    return index.lookupByKind(kind).map((ref) => ({
      value: apiVersionOf(ref.gvk),
      label: apiVersionOf(ref.gvk),
      detail: ref.gvk.kind,
    }));
  }

  const seen = new Set<string>();
  const completions: GvkCompletion[] = [];

  for (const entry of index.allKinds()) {
    for (const apiVersion of entry.apiVersions) {
      if (seen.has(apiVersion)) continue;
      seen.add(apiVersion);
      completions.push({ value: apiVersion, label: apiVersion });
    }
  }

  return completions;
}

/** Reads `apiVersion:` or `kind:` from the sub-document the cursor is in. */
function siblingValue(request: GvkCompletionRequest, key: 'apiVersion' | 'kind'): string | undefined {
  const doc = docAtLine(scanDocumentsFast(request.text), request.line);
  return key === 'apiVersion' ? doc?.apiVersion : doc?.kind;
}

/** Where the companion line belongs, and whether one is already there to replace. */
export function companionLine(
  text: string,
  line: number,
  key: 'apiVersion' | 'kind',
): { line: number; replace: boolean } {
  const doc = docAtLine(scanDocumentsFast(text), line);
  const start = doc?.startLine ?? 0;
  const lines = text.split('\n');
  const pattern = new RegExp(`^${key}:`);

  for (let i = start; i <= (doc?.endLine ?? lines.length - 1) && i < lines.length; i++) {
    if (i !== line && pattern.test(lines[i] ?? '')) return { line: i, replace: true };
  }

  // No existing line: `apiVersion` goes above `kind`, `kind` below `apiVersion`.
  return { line: key === 'apiVersion' ? line : line + 1, replace: false };
}

export function gvkOf(apiVersion: string, kind: string): GVK | undefined {
  const slash = apiVersion.indexOf('/');
  if (slash === -1) return apiVersion && kind ? { group: '', version: apiVersion, kind } : undefined;
  return { group: apiVersion.slice(0, slash), version: apiVersion.slice(slash + 1), kind };
}
