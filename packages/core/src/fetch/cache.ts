import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface CacheEntry {
  url: string;
  etag?: string;
  lastModified?: string;
  /** Epoch millis of the last successful revalidation. */
  fetchedAt: number;
  body: string;
}

export type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface SchemaCacheOptions {
  /** How long a cached body is served without revalidating. Defaults to 24 hours. */
  ttlMs?: number;
  /** Network timeout per request. Defaults to 10 seconds. */
  timeoutMs?: number;
  /** Injected for tests; defaults to the global fetch. */
  fetchImpl?: FetchLike;
  /** Alternative URL to try when the primary one fails, e.g. a mirror of the CRD catalog. */
  mirror?: (url: string) => string | undefined;
  /** Called when a request fails and a stale copy is served instead. */
  onStale?: (url: string, error: Error) => void;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Fetches schemas and keeps them on disk.
 *
 * Written around one requirement that shapes everything else: a schema that has been fetched once
 * must keep working with no network. Editors get opened on planes and in cafés, and a Kubernetes
 * manifest losing its completions because raw.githubusercontent is unreachable is a worse failure
 * than a slightly out-of-date schema. So a stale copy is always preferred to an error, and the TTL
 * only decides when to *revalidate*, never when to discard.
 */
export class SchemaCache {
  private readonly memory = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<string>>();
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly dir: string,
    private readonly options: SchemaCacheOptions = {},
  ) {
    this.ttlMs = options.ttlMs ?? DAY_MS;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }

  /** Body for a URL, from memory, disk or the network — in that order. */
  async get(url: string): Promise<string> {
    const memory = this.memory.get(url);
    if (memory && this.isFresh(memory)) return memory.body;

    // Collapse concurrent requests: the language server asks for the same schema from several
    // documents at once, and one network round trip is enough for all of them.
    const existing = this.inFlight.get(url);
    if (existing) return existing;

    const request = this.load(url).finally(() => this.inFlight.delete(url));
    this.inFlight.set(url, request);
    return request;
  }

  async clear(): Promise<void> {
    this.memory.clear();
    await rm(this.dir, { recursive: true, force: true });
  }

  async stats(): Promise<{ entries: number; bytes: number }> {
    let entries = 0;
    let bytes = 0;

    try {
      for (const name of await readdir(this.dir)) {
        if (!name.endsWith('.json')) continue;
        entries++;
        bytes += (await stat(join(this.dir, name))).size;
      }
    } catch {
      // No cache directory yet.
    }

    return { entries, bytes };
  }

  private async load(url: string): Promise<string> {
    const cached = this.memory.get(url) ?? (await this.readDisk(url));
    if (cached) {
      this.memory.set(url, cached);
      if (this.isFresh(cached)) return cached.body;
    }

    try {
      return await this.revalidate(url, cached);
    } catch (error) {
      // Anything we have beats nothing at all.
      if (cached) {
        this.options.onStale?.(url, error as Error);
        return cached.body;
      }
      throw error;
    }
  }

  private async revalidate(url: string, cached: CacheEntry | undefined): Promise<string> {
    const headers: Record<string, string> = { 'User-Agent': 'kubeschema' };
    if (cached?.etag) headers['If-None-Match'] = cached.etag;
    if (cached?.lastModified) headers['If-Modified-Since'] = cached.lastModified;

    let response;
    try {
      response = await this.request(url, headers);
    } catch (error) {
      const mirror = this.options.mirror?.(url);
      if (!mirror || mirror === url) throw error;
      response = await this.request(mirror, headers);
    }

    if (response.status === 304 && cached) {
      const touched: CacheEntry = { ...cached, fetchedAt: Date.now() };
      await this.write(touched);
      return touched.body;
    }

    if (!response.ok) throw new Error(`GET ${url} -> ${response.status}`);

    const entry: CacheEntry = {
      url,
      etag: response.headers.get('etag') ?? undefined,
      lastModified: response.headers.get('last-modified') ?? undefined,
      fetchedAt: Date.now(),
      body: await response.text(),
    };
    await this.write(entry);
    return entry.body;
  }

  private async request(url: string, headers: Record<string, string>): ReturnType<FetchLike> {
    return this.fetchImpl(url, { headers, signal: AbortSignal.timeout(this.timeoutMs) });
  }

  private isFresh(entry: CacheEntry): boolean {
    return Date.now() - entry.fetchedAt < this.ttlMs;
  }

  private async write(entry: CacheEntry): Promise<void> {
    this.memory.set(entry.url, entry);
    try {
      await mkdir(this.dir, { recursive: true });
      await writeFile(this.path(entry.url), JSON.stringify(entry), 'utf8');
    } catch {
      // An unwritable cache directory must not break resolution; memory still holds the entry.
    }
  }

  private async readDisk(url: string): Promise<CacheEntry | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.path(url), 'utf8')) as CacheEntry;
      return typeof parsed?.body === 'string' ? parsed : undefined;
    } catch {
      // Missing or corrupt; treated the same as absent.
      return undefined;
    }
  }

  private path(url: string): string {
    return join(this.dir, `${createHash('sha256').update(url).digest('hex')}.json`);
  }
}
