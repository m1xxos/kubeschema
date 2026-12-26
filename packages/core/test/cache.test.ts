import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SchemaCache, type FetchLike } from '../src/fetch/cache.js';

const URL = 'https://schemas.example/helmrelease_v2.json';

interface Recorded {
  url: string;
  headers: Record<string, string>;
}

/** A fetch that answers from a script, and records what it was asked. */
function fakeFetch(
  responses: Array<{ status: number; body?: string; etag?: string } | Error>,
): { impl: FetchLike; calls: Recorded[] } {
  const calls: Recorded[] = [];
  let index = 0;

  const impl: FetchLike = async (url, init) => {
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    const next = responses[Math.min(index++, responses.length - 1)]!;
    if (next instanceof Error) throw next;

    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      headers: { get: (name: string) => (name.toLowerCase() === 'etag' ? (next.etag ?? null) : null) },
      text: async () => next.body ?? '',
    };
  };

  return { impl, calls };
}

describe('SchemaCache', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kubeschema-cache-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('fetches once and serves the rest from memory', async () => {
    const { impl, calls } = fakeFetch([{ status: 200, body: '{"a":1}' }]);
    const cache = new SchemaCache(dir, { fetchImpl: impl });

    expect(await cache.get(URL)).toBe('{"a":1}');
    expect(await cache.get(URL)).toBe('{"a":1}');
    expect(calls).toHaveLength(1);
  });

  it('collapses concurrent requests for the same url', async () => {
    const { impl, calls } = fakeFetch([{ status: 200, body: '{}' }]);
    const cache = new SchemaCache(dir, { fetchImpl: impl });

    await Promise.all([cache.get(URL), cache.get(URL), cache.get(URL)]);

    expect(calls).toHaveLength(1);
  });

  it('survives a restart by reading the body back off disk', async () => {
    const { impl } = fakeFetch([{ status: 200, body: '{"stored":true}' }]);
    await new SchemaCache(dir, { fetchImpl: impl }).get(URL);

    const offline = fakeFetch([new Error('offline')]);
    const restarted = new SchemaCache(dir, { fetchImpl: offline.impl, ttlMs: 0 });

    expect(await restarted.get(URL)).toBe('{"stored":true}');
  });

  it('revalidates with If-None-Match once the entry goes stale', async () => {
    const first = fakeFetch([{ status: 200, body: '{"v":1}', etag: 'W/"abc"' }]);
    await new SchemaCache(dir, { fetchImpl: first.impl }).get(URL);

    const second = fakeFetch([{ status: 304 }]);
    const cache = new SchemaCache(dir, { fetchImpl: second.impl, ttlMs: 0 });

    expect(await cache.get(URL)).toBe('{"v":1}');
    expect(second.calls[0]!.headers['If-None-Match']).toBe('W/"abc"');
  });

  it('takes the new body when the schema actually changed', async () => {
    const first = fakeFetch([{ status: 200, body: '{"v":1}', etag: 'W/"1"' }]);
    await new SchemaCache(dir, { fetchImpl: first.impl }).get(URL);

    const second = fakeFetch([{ status: 200, body: '{"v":2}', etag: 'W/"2"' }]);
    const cache = new SchemaCache(dir, { fetchImpl: second.impl, ttlMs: 0 });

    expect(await cache.get(URL)).toBe('{"v":2}');
  });

  it('serves a stale body rather than failing when the network is down', async () => {
    const first = fakeFetch([{ status: 200, body: '{"cached":true}' }]);
    await new SchemaCache(dir, { fetchImpl: first.impl }).get(URL);

    const onStale = vi.fn();
    const cache = new SchemaCache(dir, { fetchImpl: fakeFetch([new Error('ENOTFOUND')]).impl, ttlMs: 0, onStale });

    // The whole point of the cache: a manifest keeps its completions on a plane.
    expect(await cache.get(URL)).toBe('{"cached":true}');
    expect(onStale).toHaveBeenCalledOnce();
  });

  it('throws when there is nothing cached and the network is down', async () => {
    const cache = new SchemaCache(dir, { fetchImpl: fakeFetch([new Error('ENOTFOUND')]).impl });

    await expect(cache.get(URL)).rejects.toThrow(/ENOTFOUND/);
  });

  it('falls back to a mirror when the primary host fails', async () => {
    const { impl, calls } = fakeFetch([new Error('rate limited'), { status: 200, body: '{"from":"mirror"}' }]);
    const cache = new SchemaCache(dir, {
      fetchImpl: impl,
      mirror: (url) => url.replace('schemas.example', 'mirror.example'),
    });

    expect(await cache.get(URL)).toBe('{"from":"mirror"}');
    expect(calls[1]!.url).toContain('mirror.example');
  });

  it('recovers from a corrupt cache file instead of failing', async () => {
    const cache = new SchemaCache(dir, { fetchImpl: fakeFetch([{ status: 200, body: '{"ok":1}' }]).impl });
    await cache.get(URL);

    const [file] = await readdir(dir);
    await writeFile(join(dir, file!), 'not json at all', 'utf8');

    const fresh = new SchemaCache(dir, { fetchImpl: fakeFetch([{ status: 200, body: '{"refetched":1}' }]).impl });
    expect(await fresh.get(URL)).toBe('{"refetched":1}');
  });

  it('reports and clears what it is holding', async () => {
    const cache = new SchemaCache(dir, { fetchImpl: fakeFetch([{ status: 200, body: '{"a":1}' }]).impl });
    await cache.get(URL);

    expect((await cache.stats()).entries).toBe(1);

    await cache.clear();
    expect((await cache.stats()).entries).toBe(0);
  });

  it('keeps working when the cache directory cannot be written', async () => {
    // A regular file blocks directory creation on every platform, including as root.
    const blocked = join(dir, 'file');
    await writeFile(blocked, '');
    const cache = new SchemaCache(join(blocked, 'schemas'), {
      fetchImpl: fakeFetch([{ status: 200, body: '{"ok":1}' }]).impl,
    });

    expect(await cache.get(URL)).toBe('{"ok":1}');
  });
});
