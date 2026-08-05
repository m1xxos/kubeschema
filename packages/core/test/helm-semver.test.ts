import { describe, expect, it } from 'vitest';

import { compareVersions, highestMatching, parseVersion, satisfies } from '../src/helm/semver.js';

function version(raw: string) {
  const parsed = parseVersion(raw);
  if (!parsed) throw new Error(`unparseable: ${raw}`);
  return parsed;
}

describe('parseVersion', () => {
  it('accepts the v prefix charts use inconsistently', () => {
    expect(parseVersion('v1.20.3')).toMatchObject({ major: 1, minor: 20, patch: 3 });
    expect(parseVersion('1.20.3')).toMatchObject({ major: 1, minor: 20, patch: 3 });
  });

  it('accepts build metadata, which vendored charts use', () => {
    // A locally patched Vault chart in a real repo is version `0.29.4+yckms`.
    expect(parseVersion('0.29.4+yckms')).toMatchObject({ major: 0, minor: 29, patch: 4 });
  });

  it('rejects a range', () => {
    expect(parseVersion('>= 1.4.0')).toBeUndefined();
  });
});

describe('compareVersions', () => {
  it('sorts a prerelease below its release', () => {
    expect(compareVersions(version('5.0.0-rc3'), version('5.0.0'))).toBeLessThan(0);
  });

  it('sorts numeric prerelease identifiers numerically', () => {
    expect(compareVersions(version('5.0.0-rc.2'), version('5.0.0-rc.10'))).toBeLessThan(0);
  });
});

describe('satisfies', () => {
  it('handles the ranges Flux sources actually carry', () => {
    expect(satisfies('>= v1.4.0', version('1.5.0'))).toBe(true);
    expect(satisfies('>= v1.4.0', version('1.3.9'))).toBe(false);
    expect(satisfies('>=5.22.2', version('5.22.2'))).toBe(true);
    expect(satisfies('>= 4.55.0', version('4.60.1'))).toBe(true);
  });

  it('excludes prereleases unless the range mentions one', () => {
    expect(satisfies('>= 1.0.0', version('2.0.0-rc1'))).toBe(false);
    expect(satisfies('>= 1.0.0-0', version('2.0.0-rc1'))).toBe(true);
  });

  it('handles caret and tilde', () => {
    expect(satisfies('^1.2.3', version('1.9.0'))).toBe(true);
    expect(satisfies('^1.2.3', version('2.0.0'))).toBe(false);
    expect(satisfies('~1.2.3', version('1.2.9'))).toBe(true);
    expect(satisfies('~1.2.3', version('1.3.0'))).toBe(false);
  });

  it('treats ^0.x as pinning the minor, as semver requires', () => {
    expect(satisfies('^0.29.1', version('0.29.9'))).toBe(true);
    expect(satisfies('^0.29.1', version('0.30.0'))).toBe(false);
  });

  it('handles x-ranges', () => {
    expect(satisfies('1.18.x', version('1.18.6'))).toBe(true);
    expect(satisfies('1.18.x', version('1.19.0'))).toBe(false);
  });

  it('matches nothing when the range is not understood', () => {
    // Guessing wrong here means silently offering another chart's values.
    expect(satisfies('=~ weird', version('1.0.0'))).toBe(false);
  });
});

describe('highestMatching', () => {
  it('picks the newest tag inside the range', () => {
    const tags = ['v5.0.0-rc0', 'v5.0.0', 'v5.22.2', 'v5.23.0', 'v6.0.0'];

    // `>=` has no upper bound, so a major bump is in range — which is what Flux itself would
    // install from this source, and therefore the chart whose values belong here.
    expect(highestMatching(tags, '>= 5.22.2')).toBe('v6.0.0');
    expect(highestMatching(tags, '~5.22.0')).toBe('v5.22.2');
  });

  it('skips tags that are not versions at all', () => {
    expect(highestMatching(['latest', 'stable', '1.2.3'], '>= 1.0.0')).toBe('1.2.3');
  });

  it('ignores prereleases when no range is given', () => {
    expect(highestMatching(['2.0.0-rc1', '1.9.0'], undefined)).toBe('1.9.0');
  });
});
