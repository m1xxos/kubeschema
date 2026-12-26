import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { Lru } from '../../lru.js';
import { chartKey, isExactVersion, type ChartLocation } from '../chart.js';
import { highestMatching } from '../semver.js';
import type { ChartArtifacts } from '../values-schema.js';
import { absoluteChartUrl, versionsFor } from './repo-index.js';
import { readChartTarball, type ChartPackage } from './tarball.js';

export type ChartFetch = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  statusText: string;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
  json(): Promise<unknown>;
}>;

export interface ChartLoaderOptions {
  /** Where fetched chart artifacts are stored between sessions. */
  cacheDir: string;
  /** Look in the `helm` CLI's own repository cache before going to the network. */
  useHelmCache?: boolean;
  /** Overrides the detected helm cache locations; mainly for tests. */
  helmCacheDirs?: string[];
  /** Workspace roots paired with the git remote they were cloned from. */
  workspaces?: Array<{ root: string; remote?: string }>;
  fetchImpl?: ChartFetch;
  timeoutMs?: number;
  onLog?: (message: string) => void;
}

const USER_AGENT = 'kubeschema';

/**
 * Gets a chart's `values.yaml` and `values.schema.json`, from wherever they happen to live.
 *
 * Four sources, tried cheapest first. The local `helm` cache is checked before the network because
 * anyone editing a HelmRelease has usually already pulled that chart, which turns the common case
 * into a file read and makes the feature work with no connection at all.
 */
export class ChartLoader {
  private readonly memory = new Lru<string, ChartArtifacts>(32);
  private readonly refresh = new Set<string>();
  private readonly inFlight = new Map<string, Promise<ChartArtifacts | undefined>>();
  /** Chart key -> resolved concrete version, so a range is only resolved once per session. */
  private readonly resolvedVersions = new Map<string, string>();

  constructor(private options: ChartLoaderOptions) {}

  /**
   * Tell the loader which directories are checkouts of which git remotes.
   *
   * Set after construction because a language server only learns its workspace roots from the
   * `initialize` request, which arrives well after the loader exists.
   */
  setWorkspaces(workspaces: Array<{ root: string; remote?: string }>): void {
    this.options = { ...this.options, workspaces };
  }

  /** Everything known about a chart, or undefined when it cannot be reached. */
  async load(location: ChartLocation): Promise<ChartArtifacts | undefined> {
    const key = chartKey(location);

    const cached = this.memory.get(key);
    if (cached) return cached;

    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const pending = this.loadUncached(key, location).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, pending);
    return pending;
  }

  /** Drop a chart so the next request refetches it. */
  forget(location: ChartLocation): void {
    this.memory.delete(chartKey(location));
    this.refresh.add(chartKey(location));
    this.resolvedVersions.delete(chartKey(location));
  }

  clear(): void {
    this.memory.clear();
    this.resolvedVersions.clear();
  }

  private async loadUncached(key: string, location: ChartLocation): Promise<ChartArtifacts | undefined> {
    const refresh = this.refresh.delete(key);
    const stored = location.type === 'local' || refresh ? undefined : await this.readDisk(key);
    if (stored) {
      this.memory.set(key, stored);
      return stored;
    }

    let artifacts: ChartArtifacts | undefined;
    try {
      artifacts = await this.fetchChart(location);
    } catch (error) {
      this.options.onLog?.(`could not load ${key}: ${(error as Error).message}`);
      return undefined;
    }

    if (!artifacts || (!artifacts.valuesYaml && !artifacts.valuesSchemaJson)) return undefined;

    this.memory.set(key, artifacts);
    if (location.type !== 'local') await this.writeDisk(key, artifacts);
    return artifacts;
  }

  private async fetchChart(location: ChartLocation): Promise<ChartArtifacts | undefined> {
    switch (location.type) {
      case 'local':
        return readChartDirectory(location.path);
      case 'git':
        return this.fetchGit(location);
      case 'oci':
        return this.fetchOci(location);
      case 'http':
        return this.fetchHttp(location);
    }
  }

  /**
   * A git-backed chart, which Flux uses for forks and for charts vendored in the cluster repo.
   *
   * When the GitRepository points at the workspace's own remote the chart is already on disk —
   * that is how `chart: ./assets/vault` resolves, and it costs nothing and works offline. Anything
   * else is read from GitHub's raw endpoint at the pinned ref, which covers the remaining case
   * without shelling out to git.
   */
  private async fetchGit(location: Extract<ChartLocation, { type: 'git' }>): Promise<ChartArtifacts | undefined> {
    const local = this.workspacePathFor(location.url, location.path);
    if (local) {
      const artifacts = await readChartDirectory(local);
      if (artifacts) return artifacts;
    }

    const repo = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(location.url);
    if (!repo) return undefined;

    const base = `https://raw.githubusercontent.com/${repo[1]}/${repo[2]}/${location.ref ?? 'HEAD'}`;
    const path = location.path.replace(/^\.\//, '').replace(/\/+$/, '');

    const [valuesYaml, valuesSchemaJson] = await Promise.all([
      this.tryText(`${base}/${path}/values.yaml`),
      this.tryText(`${base}/${path}/values.schema.json`),
    ]);

    return valuesYaml || valuesSchemaJson ? { valuesYaml, valuesSchemaJson } : undefined;
  }

  private workspacePathFor(remoteUrl: string, chartPath: string): string | undefined {
    const wanted = normalizeRemote(remoteUrl);

    for (const workspace of this.options.workspaces ?? []) {
      if (workspace.remote && normalizeRemote(workspace.remote) === wanted) {
        return join(workspace.root, chartPath.replace(/^\.\//, ''));
      }
    }
    return undefined;
  }

  /** OCI: an anonymous token, then the manifest, then the one layer that holds the chart. */
  private async fetchOci(location: Extract<ChartLocation, { type: 'oci' }>): Promise<ChartArtifacts | undefined> {
    const { host, repository } = splitOciRef(location.ref);
    const token = await this.registryToken(host, repository);

    const version = await this.resolveOciVersion(location, host, repository, token);
    if (!version) return undefined;

    const manifest = (await this.json(
      `https://${host}/v2/${repository}/manifests/${version}`,
      {
        ...token,
        Accept:
          'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json',
      },
    )) as { layers?: Array<{ mediaType?: string; digest?: string }> } | undefined;

    const layer = manifest?.layers?.find((entry) =>
      entry.mediaType?.includes('helm.chart.content'),
    );
    if (!layer?.digest) return undefined;

    const blob = await this.bytes(`https://${host}/v2/${repository}/blobs/${layer.digest}`, token);
    return blob ? await readChartTarball(blob) : undefined;
  }

  private async resolveOciVersion(
    location: Extract<ChartLocation, { type: 'oci' }>,
    host: string,
    repository: string,
    token: Record<string, string>,
  ): Promise<string | undefined> {
    if (isExactVersion(location.version)) return location.version;

    const key = chartKey(location);
    const known = this.resolvedVersions.get(key);
    if (known) return known;

    const tags = await this.listTags(host, repository, token);
    const picked = highestMatching(tags, location.version);
    if (picked) this.resolvedVersions.set(key, picked);
    return picked;
  }

  /** Tag listing is paginated, and the newest tags are usually last. */
  private async listTags(
    host: string,
    repository: string,
    token: Record<string, string>,
  ): Promise<string[]> {
    const tags: string[] = [];
    let url: string | undefined = `https://${host}/v2/${repository}/tags/list?n=1000`;

    for (let page = 0; url && page < 10; page++) {
      const body = (await this.json(url, token)) as { tags?: string[] } | undefined;
      if (!body?.tags?.length) break;

      tags.push(...body.tags);
      url = body.tags.length < 1000 ? undefined : `${url.split('&last=')[0]}&last=${body.tags.at(-1)}`;
    }

    return tags;
  }

  private async registryToken(host: string, repository: string): Promise<Record<string, string>> {
    // Public charts on ghcr.io, quay.io and Docker Hub all hand out a pull token with no
    // credentials at all; a private registry simply fails here and the chart stays unresolved.
    const realm = TOKEN_ENDPOINTS[host] ?? `https://${host}/token`;
    const url = `${realm}?scope=repository:${repository}:pull&service=${host}`;

    const body = (await this.json(url, {}).catch(() => undefined)) as
      | { token?: string; access_token?: string }
      | undefined;

    const token = body?.token ?? body?.access_token;
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  /** Classic HTTP repository: the helm cache, then the index, then the tarball. */
  private async fetchHttp(location: Extract<ChartLocation, { type: 'http' }>): Promise<ChartArtifacts | undefined> {
    if (this.options.useHelmCache !== false && isExactVersion(location.version)) {
      const local = await this.fromHelmCache(location.chart, location.version);
      if (local) return local;
    }

    const indexYaml = await this.tryText(`${location.repoUrl.replace(/\/+$/, '')}/index.yaml`);
    if (!indexYaml) return undefined;

    const versions = versionsFor(indexYaml, location.chart);
    if (versions.size === 0) return undefined;

    const version = isExactVersion(location.version)
      ? pickExact(versions, location.version)
      : highestMatching([...versions.keys()], location.version);
    const url = version ? versions.get(version) : undefined;
    if (!url) return undefined;

    const tarball = await this.bytes(absoluteChartUrl(location.repoUrl, url), {});
    return tarball ? await readChartTarball(tarball) : undefined;
  }

  /**
   * The `helm` CLI's own download cache.
   *
   * Its filenames carry no repository, so `cilium-1.18.6.tgz` from two different repositories
   * would be indistinguishable. Reading `Chart.yaml` back out of the archive is what makes the hit
   * trustworthy rather than merely likely.
   */
  private async fromHelmCache(chart: string, version: string): Promise<ChartArtifacts | undefined> {
    const bare = version.replace(/^v/, '');

    for (const dir of this.options.helmCacheDirs ?? helmCacheDirs()) {
      for (const candidate of new Set([version, bare, `v${bare}`])) {
        let bytes: Uint8Array;
        try {
          bytes = await readFile(join(dir, `${chart}-${candidate}.tgz`));
        } catch {
          continue;
        }

        const pkg = await readChartTarball(bytes).catch(() => undefined);
        if (pkg && matchesChart(pkg, chart, version)) {
          this.options.onLog?.(`${chart} ${version} came from the local helm cache`);
          return pkg;
        }
      }
    }

    return undefined;
  }

  private async json(url: string, headers: Record<string, string>): Promise<unknown> {
    const response = await this.request(url, headers);
    return response.ok ? await response.json() : undefined;
  }

  private async bytes(url: string, headers: Record<string, string>): Promise<Uint8Array | undefined> {
    const response = await this.request(url, headers);
    return response.ok ? new Uint8Array(await response.arrayBuffer()) : undefined;
  }

  private async tryText(url: string): Promise<string | undefined> {
    try {
      const response = await this.request(url, {});
      return response.ok ? await response.text() : undefined;
    } catch {
      return undefined;
    }
  }

  private async request(url: string, headers: Record<string, string>) {
    const fetchImpl = this.options.fetchImpl ?? (globalThis.fetch as unknown as ChartFetch);
    return fetchImpl(url, {
      headers: { 'User-Agent': USER_AGENT, ...headers },
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 20_000),
    });
  }

  private async readDisk(key: string): Promise<ChartArtifacts | undefined> {
    try {
      const raw = await readFile(this.diskPath(key), 'utf8');
      return JSON.parse(raw) as ChartArtifacts;
    } catch {
      return undefined;
    }
  }

  private async writeDisk(key: string, artifacts: ChartArtifacts): Promise<void> {
    try {
      await mkdir(this.options.cacheDir, { recursive: true });
      await writeFile(this.diskPath(key), JSON.stringify(artifacts), 'utf8');
    } catch {
      // An unwritable cache costs a refetch next session, nothing more.
    }
  }

  private diskPath(key: string): string {
    return join(this.options.cacheDir, `${createHash('sha256').update(key).digest('hex')}.json`);
  }
}

/** Registries whose token endpoint is not on the registry host itself. */
const TOKEN_ENDPOINTS: Record<string, string> = {
  'registry-1.docker.io': 'https://auth.docker.io/token',
  'docker.io': 'https://auth.docker.io/token',
  'quay.io': 'https://quay.io/v2/auth',
};

/** Read a chart straight from a directory — a vendored chart, or one already checked out. */
export async function readChartDirectory(path: string): Promise<ChartArtifacts | undefined> {
  const [valuesYaml, valuesSchemaJson] = await Promise.all([
    readFile(join(path, 'values.yaml'), 'utf8').catch(() => undefined),
    readFile(join(path, 'values.schema.json'), 'utf8').catch(() => undefined),
  ]);

  return valuesYaml || valuesSchemaJson ? { valuesYaml, valuesSchemaJson } : undefined;
}

/** Where the `helm` CLI keeps downloaded charts, per platform. */
export function helmCacheDirs(): string[] {
  const explicit = process.env.HELM_CACHE_HOME;
  if (explicit) return [join(explicit, 'repository')];

  const home = homedir();
  return [
    join(home, 'Library', 'Caches', 'helm', 'repository'),
    join(process.env.XDG_CACHE_HOME ?? join(home, '.cache'), 'helm', 'repository'),
  ];
}

function matchesChart(pkg: ChartPackage, chart: string, version: string): boolean {
  if (pkg.name !== undefined && pkg.name !== chart) return false;
  if (pkg.version === undefined) return true;
  return pkg.version.replace(/^v/, '') === version.replace(/^v/, '');
}

/** Repositories are inconsistent about the `v` prefix, so match on the bare number. */
function pickExact(versions: Map<string, string>, wanted: string): string | undefined {
  if (versions.has(wanted)) return wanted;

  const bare = wanted.replace(/^v/, '');
  for (const version of versions.keys()) {
    if (version.replace(/^v/, '') === bare) return version;
  }
  return undefined;
}

function splitOciRef(ref: string): { host: string; repository: string } {
  const withoutScheme = ref.replace(/^oci:\/\//, '').replace(/\/+$/, '');
  const slash = withoutScheme.indexOf('/');

  return slash === -1
    ? { host: withoutScheme, repository: '' }
    : { host: withoutScheme.slice(0, slash), repository: withoutScheme.slice(slash + 1) };
}

/** Compare git remotes across the ssh/https and `.git` spellings of the same repository. */
function normalizeRemote(url: string): string {
  return url
    .trim()
    .replace(/^git@([^:]+):/, 'https://$1/')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}
