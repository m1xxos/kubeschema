import { describe, expect, it } from 'vitest';

import { compareK8sVersions, preferredVersion } from '../src/version.js';

describe('compareK8sVersions', () => {
  it('orders GA ahead of every pre-release, regardless of major', () => {
    const versions = ['v2alpha1', 'v1beta1', 'v2beta2', 'v1', 'v2'];

    expect([...versions].sort(compareK8sVersions)).toEqual(['v2', 'v1', 'v2beta2', 'v1beta1', 'v2alpha1']);
  });

  it('orders beta ahead of alpha', () => {
    expect(compareK8sVersions('v1beta1', 'v1alpha1')).toBeLessThan(0);
  });

  it('orders higher minors first within a stage', () => {
    expect(['v1beta1', 'v1beta2'].sort(compareK8sVersions)).toEqual(['v1beta2', 'v1beta1']);
  });

  it('sorts unparseable versions last but keeps them stable', () => {
    expect(['weird', 'v1'].sort(compareK8sVersions)).toEqual(['v1', 'weird']);
  });
});

describe('preferredVersion', () => {
  it('picks the Flux HelmRelease GA version over its betas', () => {
    expect(preferredVersion(['v1', 'v2', 'v2beta1', 'v2beta2'])).toBe('v2');
  });

  it('returns undefined for an empty set', () => {
    expect(preferredVersion([])).toBeUndefined();
  });
});
