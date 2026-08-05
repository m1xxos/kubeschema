/**
 * Just enough semver to pick a chart version.
 *
 * Flux writes ranges rather than pins on every OCIRepository — `>= 1.4.0`, `>=5.22.2`, `~1.2` —
 * so a reference alone does not say which chart to fetch, and the registry's tag list has to be
 * narrowed. A full semver implementation is not needed for that, and pulling one in for four
 * comparators is not worth the dependency.
 */

export interface Version {
  major: number;
  minor: number;
  patch: number;
  /** Dot-separated identifiers after `-`; empty for a release. */
  prerelease: string[];
  raw: string;
}

const VERSION_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseVersion(raw: string): Version | undefined {
  const match = VERSION_RE.exec(raw.trim());
  if (!match) return undefined;

  return {
    major: Number(match[1]),
    minor: Number(match[2] ?? 0),
    patch: Number(match[3] ?? 0),
    prerelease: match[4] ? match[4].split('.') : [],
    raw,
  };
}

/** Standard precedence: numbers ascending, and a prerelease sorts below its release. */
export function compareVersions(a: Version, b: Version): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;

  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;

  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const left = a.prerelease[i];
    const right = b.prerelease[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;

    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) return Number(left) - Number(right);
    if (leftNumeric) return -1;
    if (rightNumeric) return 1;
    return left < right ? -1 : 1;
  }

  return 0;
}

/**
 * Whether a version satisfies a range.
 *
 * Supports the comparators that actually appear on Flux sources: `>=`, `>`, `<=`, `<`, `=`, `^`,
 * `~`, `x`-ranges and a bare version. Several comparators separated by spaces are an AND; `||` is
 * an OR. Anything unrecognised matches nothing rather than everything — silently picking the wrong
 * chart is worse than offering no completions.
 */
export function satisfies(range: string, version: Version): boolean {
  const trimmed = range.trim();
  if (trimmed === '' || trimmed === '*') return version.prerelease.length === 0;

  // `>= 1.4.0` is written with a space on every Flux source there is, so the operator has to be
  // glued back to its operand before splitting, or the two halves become separate comparators and
  // nothing ever matches.
  const glued = trimmed.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1');

  return glued
    .split('||')
    .some((clause) =>
      clause
        .trim()
        .split(/\s*,\s*|\s+/)
        .filter(Boolean)
        .every((part) => matches(part, version, trimmed)),
    );
}

function matches(comparator: string, version: Version, fullRange: string): boolean {
  // A prerelease is only ever a candidate when the range asks for one, which is the rule every
  // semver implementation follows and the reason `>= 1.0.0` does not resolve to `2.0.0-rc1`.
  if (version.prerelease.length > 0 && !fullRange.includes('-')) return false;

  const operator = /^(>=|<=|>|<|=|\^|~)/.exec(comparator)?.[1] ?? '';
  const rest = comparator.slice(operator.length).trim();

  if (operator === '^' || operator === '~') {
    const bound = parseVersion(rest.replace(/\.[xX*]/g, '.0'));
    if (!bound) return false;
    if (compareVersions(version, bound) < 0) return false;

    if (operator === '~') return version.major === bound.major && version.minor === bound.minor;
    // `^0.x` is special-cased by semver: below 1.0.0 the minor acts as the major.
    return bound.major === 0
      ? version.major === 0 && version.minor === bound.minor
      : version.major === bound.major;
  }

  // `1.18.x` / `1.18` mean "any patch", which is a range rather than a comparison.
  if (!operator && /[xX*]/.test(rest || comparator)) {
    const pattern = (rest || comparator).split('.');
    const actual = [version.major, version.minor, version.patch];
    return pattern.every((segment, i) => /[xX*]/.test(segment) || Number(segment) === actual[i]);
  }

  const bound = parseVersion(rest || comparator);
  if (!bound) return false;

  const order = compareVersions(version, bound);
  switch (operator) {
    case '>=':
      return order >= 0;
    case '>':
      return order > 0;
    case '<=':
      return order <= 0;
    case '<':
      return order < 0;
    default:
      return order === 0;
  }
}

/** The newest version in `candidates` that satisfies `range`, or undefined. */
export function highestMatching(candidates: string[], range: string | undefined): string | undefined {
  let best: Version | undefined;

  for (const candidate of candidates) {
    const version = parseVersion(candidate);
    if (!version) continue;
    if (range && !satisfies(range, version)) continue;
    if (!range && version.prerelease.length > 0) continue;
    if (!best || compareVersions(version, best) > 0) best = version;
  }

  return best?.raw;
}
