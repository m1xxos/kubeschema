const VERSION_RE = /^v(\d+)(?:(alpha|beta)(\d+))?$/;

const STAGE_RANK: Record<string, number> = { ga: 2, beta: 1, alpha: 0 };

interface ParsedVersion {
  major: number;
  stage: number;
  minor: number;
}

function parseVersion(version: string): ParsedVersion | undefined {
  const m = VERSION_RE.exec(version);
  if (!m) return undefined;
  return {
    major: Number(m[1]),
    stage: STAGE_RANK[m[2] ?? 'ga']!,
    minor: m[3] ? Number(m[3]) : 0,
  };
}

/**
 * Kubernetes API version precedence, newest/most-stable first.
 *
 * `v2` > `v1` > `v2beta2` > `v2beta1` > `v1beta1` > `v2alpha1` — GA beats every pre-release
 * regardless of major, which is the ordering `kubectl` and apiserver discovery use.
 * Returns a comparator result, so `versions.sort(compareK8sVersions)` puts the preferred one first.
 */
export function compareK8sVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);

  if (!pa && !pb) return a.localeCompare(b);
  if (!pa) return 1;
  if (!pb) return -1;

  if (pa.stage !== pb.stage) return pb.stage - pa.stage;
  if (pa.major !== pb.major) return pb.major - pa.major;
  return pb.minor - pa.minor;
}

/** The preferred version out of a set, using {@link compareK8sVersions}. */
export function preferredVersion(versions: readonly string[]): string | undefined {
  if (versions.length === 0) return undefined;
  return [...versions].sort(compareK8sVersions)[0];
}
