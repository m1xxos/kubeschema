import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { pack } from 'tar-stream';
import { beforeEach, describe, expect, it } from 'vitest';

import type { ChartLocation } from '../src/helm/chart.js';
import { ChartLoader, type ChartFetch } from '../src/helm/fetch/loader.js';
import { versionsFor } from '../src/helm/fetch/repo-index.js';
import { readChartTarball } from '../src/helm/fetch/tarball.js';

/** Build a real `.tgz` in memory, so the extraction path under test is the production one. */
async function chartTarball(files: Record<string, string>): Promise<Uint8Array> {
  const tar = pack();
  for (const [name, body] of Object.entries(files)) tar.entry({ name }, body);
  tar.finalize();

  const chunks: Buffer[] = [];
  for await (const chunk of tar) chunks.push(chunk as Buffer);

  return new Uint8Array(gzipSync(Buffer.concat(chunks)));
}

const CILIUM_TGZ = await chartTarball({
    'cilium/Chart.yaml': 'apiVersion: v2\nname: cilium\nversion: 1.18.6\n',
    'cilium/values.yaml': '# -- Configure IP Address Management mode.\nipam:\n  mode: cluster-pool\n',
    'cilium/values.schema.json': JSON.stringify({
      type: 'object',
      properties: { ipam: { type: 'object', properties: { mode: { type: 'string' } } } },
    }),
    // A bundled subchart, which must not be mistaken for the chart being edited.
    'cilium/charts/envoy/values.yaml': 'unrelated: true\n',
});

/** A fetch stub that answers a fixed routing table and records what was asked for. */
function stubFetch(routes: Record<string, string | Uint8Array>, log: string[] = []): ChartFetch {
  return async (url) => {
    log.push(url);
    const key = Object.keys(routes).find((route) => url.startsWith(route));
    const body = key === undefined ? undefined : routes[key]!;

    return {
      ok: body !== undefined,
      status: body === undefined ? 404 : 200,
      statusText: body === undefined ? 'Not Found' : 'OK',
      text: async () => (typeof body === 'string' ? body : ''),
      json: async () => JSON.parse(typeof body === 'string' ? body : '{}') as unknown,
      arrayBuffer: async () =>
        typeof body === 'string'
          ? new TextEncoder().encode(body).buffer
          : (body!.buffer.slice(body!.byteOffset, body!.byteOffset + body!.byteLength) as ArrayBuffer),
    };
  };
}

let cacheDir: string;

beforeEach(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), 'kubeschema-charts-'));
});

describe('readChartTarball', () => {
  it('reads the three files that describe a chart', async () => {
    const pkg = await readChartTarball(CILIUM_TGZ);

    expect(pkg.name).toBe('cilium');
    expect(pkg.version).toBe('1.18.6');
    expect(pkg.valuesYaml).toContain('mode: cluster-pool');
    expect(pkg.valuesSchemaJson).toContain('"ipam"');
  });

  it('ignores a subchart, whose values describe a different shape', () => {
    // An umbrella chart nests a dependency's values under a key of its own, so letting
    // `charts/envoy/values.yaml` through would overwrite the real answer with a wrong one.
    return expect(readChartTarball(CILIUM_TGZ)).resolves.toMatchObject({
      valuesYaml: expect.not.stringContaining('unrelated'),
    });
  });
});

describe('ChartLoader over HTTP', () => {
  const location: ChartLocation = {
    type: 'http',
    repoUrl: 'https://helm.cilium.io',
    chart: 'cilium',
    version: '1.18.6',
  };

  const index = `apiVersion: v1
entries:
  cilium:
  - annotations:
      artifacthub.io/crds: "- kind: X"
    name: cilium
    urls:
    - cilium-1.18.6.tgz
    version: 1.18.6
  - name: cilium
    urls:
    - cilium-1.17.0.tgz
    version: 1.17.0
`;

  it('resolves through the repository index and unpacks the tarball', async () => {
    const loader = new ChartLoader({
      cacheDir,
      useHelmCache: false,
      fetchImpl: stubFetch({
        'https://helm.cilium.io/index.yaml': index,
        'https://helm.cilium.io/cilium-1.18.6.tgz': CILIUM_TGZ,
      }),
    });

    await expect(loader.load(location)).resolves.toMatchObject({
      valuesYaml: expect.stringContaining('cluster-pool'),
    });
  });

  it('goes to the network only once, then answers from the on-disk cache', async () => {
    const log: string[] = [];
    const routes = {
      'https://helm.cilium.io/index.yaml': index,
      'https://helm.cilium.io/cilium-1.18.6.tgz': CILIUM_TGZ,
    };

    const first = new ChartLoader({ cacheDir, useHelmCache: false, fetchImpl: stubFetch(routes, log) });
    await first.load(location);
    const afterFirst = log.length;

    // A fresh loader, so only the shared cache directory can carry the answer across.
    const second = new ChartLoader({ cacheDir, useHelmCache: false, fetchImpl: stubFetch(routes, log) });
    await expect(second.load(location)).resolves.toBeDefined();

    expect(afterFirst).toBeGreaterThan(0);
    expect(log).toHaveLength(afterFirst);
    second.forget(location);
    await second.load(location);
    expect(log.length).toBeGreaterThan(afterFirst);
  });

  it('returns nothing rather than throwing when the repository is unreachable', async () => {
    const loader = new ChartLoader({
      cacheDir,
      useHelmCache: false,
      fetchImpl: async () => {
        throw new Error('getaddrinfo ENOTFOUND');
      },
    });

    await expect(loader.load(location)).resolves.toBeUndefined();
  });

  it('matches a version the repository spells with a v prefix', async () => {
    const loader = new ChartLoader({
      cacheDir,
      useHelmCache: false,
      fetchImpl: stubFetch({
        'https://helm.cilium.io/index.yaml': index.replace(/version: 1\.18\.6/, 'version: v1.18.6'),
        'https://helm.cilium.io/cilium-1.18.6.tgz': CILIUM_TGZ,
      }),
    });

    await expect(loader.load(location)).resolves.toBeDefined();
  });
});

describe('ChartLoader over the local helm cache', () => {
  it('prefers a chart the helm CLI already downloaded', async () => {
    const helmDir = await mkdtemp(join(tmpdir(), 'helm-repo-'));
    await writeFile(join(helmDir, 'cilium-1.18.6.tgz'), CILIUM_TGZ);

    const log: string[] = [];
    const loader = new ChartLoader({
      cacheDir,
      helmCacheDirs: [helmDir],
      fetchImpl: stubFetch({}, log),
    });

    await expect(
      loader.load({ type: 'http', repoUrl: 'https://helm.cilium.io', chart: 'cilium', version: '1.18.6' }),
    ).resolves.toMatchObject({ valuesYaml: expect.stringContaining('cluster-pool') });
    expect(log).toEqual([]);
  });

  it('rejects a same-named file from a different chart', async () => {
    // helm's filenames carry no repository, so `cilium-1.18.6.tgz` could be anyone's. Reading
    // Chart.yaml back is what makes the hit trustworthy instead of merely likely.
    const helmDir = await mkdtemp(join(tmpdir(), 'helm-repo-'));
    await writeFile(
      join(helmDir, 'cilium-1.18.6.tgz'),
      await chartTarball({
        'cilium/Chart.yaml': 'name: something-else\nversion: 1.18.6\n',
        'cilium/values.yaml': 'wrong: true\n',
      }),
    );

    const loader = new ChartLoader({
      cacheDir,
      helmCacheDirs: [helmDir],
      fetchImpl: stubFetch({}),
    });

    await expect(
      loader.load({ type: 'http', repoUrl: 'https://helm.cilium.io', chart: 'cilium', version: '1.18.6' }),
    ).resolves.toBeUndefined();
  });
});

describe('ChartLoader over OCI', () => {
  it('resolves a semver range through the tag list, then pulls the chart layer', async () => {
    const log: string[] = [];
    const loader = new ChartLoader({
      cacheDir,
      fetchImpl: stubFetch(
        {
          'https://ghcr.io/token': JSON.stringify({ token: 'anonymous' }),
          'https://ghcr.io/v2/org/chart/tags/list': JSON.stringify({
            tags: ['v5.0.0', 'v5.22.2', 'v5.23.0'],
          }),
          'https://ghcr.io/v2/org/chart/manifests/v5.23.0': JSON.stringify({
            layers: [
              { mediaType: 'application/vnd.cncf.helm.chart.provenance.v1.prov', digest: 'sha256:prov' },
              { mediaType: 'application/vnd.cncf.helm.chart.content.v1.tar+gzip', digest: 'sha256:body' },
            ],
          }),
          'https://ghcr.io/v2/org/chart/blobs/sha256:body': CILIUM_TGZ,
        },
        log,
      ),
    });

    await expect(
      loader.load({ type: 'oci', ref: 'oci://ghcr.io/org/chart', version: '>= 5.22.2' }),
    ).resolves.toMatchObject({ valuesYaml: expect.stringContaining('cluster-pool') });

    // The provenance layer must not be mistaken for the chart.
    expect(log.some((url) => url.endsWith('sha256:prov'))).toBe(false);
  });

  it('skips the tag list when the version is already exact', async () => {
    const log: string[] = [];
    const loader = new ChartLoader({
      cacheDir,
      fetchImpl: stubFetch(
        {
          'https://ghcr.io/token': JSON.stringify({ token: 'anonymous' }),
          'https://ghcr.io/v2/org/chart/manifests/1.2.3': JSON.stringify({
            layers: [{ mediaType: 'application/vnd.cncf.helm.chart.content.v1.tar+gzip', digest: 'sha256:body' }],
          }),
          'https://ghcr.io/v2/org/chart/blobs/sha256:body': CILIUM_TGZ,
        },
        log,
      ),
    });

    await loader.load({ type: 'oci', ref: 'oci://ghcr.io/org/chart', version: '1.2.3' });

    expect(log.some((url) => url.includes('/tags/list'))).toBe(false);
  });
});

describe('ChartLoader over git', () => {
  it('reads a chart vendored in the workspace itself', async () => {
    // `chart: ./assets/vault` with a GitRepository pointing at the repo being edited. The files
    // are already on disk, so this has to cost nothing and work with no network.
    const root = await mkdtemp(join(tmpdir(), 'workspace-'));
    await mkdir(join(root, 'assets', 'vault'), { recursive: true });
    await writeFile(join(root, 'assets', 'vault', 'values.yaml'), 'server:\n  ha:\n    enabled: false\n');

    const loader = new ChartLoader({
      cacheDir,
      workspaces: [{ root, remote: 'git@github.com:someone/homelab.git' }],
      fetchImpl: stubFetch({}),
    });

    await expect(
      loader.load({
        type: 'git',
        url: 'https://github.com/someone/homelab.git',
        ref: 'main',
        path: './assets/vault',
      }),
    ).resolves.toMatchObject({ valuesYaml: expect.stringContaining('ha:') });
  });
});

describe('versionsFor', () => {
  it('ignores charts other than the one asked for', () => {
    const index = `apiVersion: v1
entries:
  other:
  - name: other
    urls:
    - other-9.9.9.tgz
    version: 9.9.9
  cilium:
  - name: cilium
    urls:
    - cilium-1.18.6.tgz
    version: 1.18.6
`;

    expect([...versionsFor(index, 'cilium').keys()]).toEqual(['1.18.6']);
  });
});

it('reads updated local values on restart even when the chart path is unchanged', async () => {
  const location = { type: 'local' as const, path: cacheDir };
  const path = join(cacheDir, 'values.yaml');
  await writeFile(path, 'old: true');
  expect((await new ChartLoader({ cacheDir }).load(location))?.valuesYaml).toContain('old');
  await writeFile(path, 'new: true');
  expect((await new ChartLoader({ cacheDir }).load(location))?.valuesYaml).toContain('new');
});
