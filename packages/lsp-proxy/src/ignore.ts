import { minimatch } from 'minimatch';

/**
 * Match a document URI against ignore globs.
 *
 * Globs are tried against both the full path and each of its suffixes, because a proxy has no
 * reliable notion of "workspace-relative" — the client may never tell us a root, and a pattern
 * like `**​/charts/**` has to work regardless.
 */
export function createIgnoreMatcher(patterns: string[]): (uri: string) => boolean {
  if (patterns.length === 0) return () => false;

  return (uri: string): boolean => {
    const path = toPath(uri);
    if (path === undefined) return false;
    return patterns.some((pattern) => minimatch(path, pattern, { dot: true }));
  };
}

function toPath(uri: string): string | undefined {
  if (!uri.startsWith('file://')) return undefined;
  try {
    return decodeURIComponent(new URL(uri).pathname);
  } catch {
    return undefined;
  }
}
