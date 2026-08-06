import { SchemaIndex, type SchemaIndexData } from '@kubeschema/core';

export interface ProxySettings {
  enable: boolean;
  ignore: string[];
  skipGoTemplates: boolean;
  kubernetesVersion: string;
  sources: { core: boolean; crdCatalog: boolean; extras: boolean };
  crdCatalogUrl: string;
  schemas: Record<string, string>;
  /** Serve schema bodies from our own on-disk cache instead of letting the server fetch them. */
  cache: boolean;
  helm: { enable: boolean; useHelmCache: boolean; maxExpandedKeys: number };
  trace: boolean;
}

export const DEFAULT_SETTINGS: ProxySettings = {
  enable: true,
  ignore: ['**/templates/**', '**/charts/**', '**/*.tpl', '**/vendor/**'],
  skipGoTemplates: true,
  kubernetesVersion: '',
  sources: { core: true, crdCatalog: true, extras: true },
  crdCatalogUrl: '',
  schemas: {},
  cache: true,
  helm: { enable: true, useHelmCache: true, maxExpandedKeys: 12 },
  trace: false,
};

type Json = Record<string, unknown>;

/**
 * Reads the `kubeschema` block out of whatever the client hands us.
 *
 * Editors deliver settings through different doors — Zed sends them as `initializationOptions`
 * and again via `workspace/didChangeConfiguration` — so both paths funnel through here, and
 * anything absent falls back to the default rather than to undefined.
 */
export function readSettings(source: unknown, base: ProxySettings = DEFAULT_SETTINGS): ProxySettings {
  const root = asObject(source);
  const config = asObject(root?.kubeschema);
  if (!config) return base;

  const sources = asObject(config.sources);
  const helm = asObject(config.helm);

  return {
    enable: bool(config.enable, base.enable),
    ignore: stringArray(config.ignore, base.ignore),
    skipGoTemplates: bool(config.skipGoTemplates, base.skipGoTemplates),
    kubernetesVersion: string(config.kubernetesVersion, base.kubernetesVersion),
    sources: {
      core: bool(sources?.core, base.sources.core),
      crdCatalog: bool(sources?.crdCatalog, base.sources.crdCatalog),
      extras: bool(sources?.extras, base.sources.extras),
    },
    crdCatalogUrl: string(config.crdCatalogUrl, base.crdCatalogUrl),
    schemas: stringRecord(config.schemas, base.schemas),
    cache: bool(config.cache, base.cache),
    helm: {
      enable: bool(helm?.enable, base.helm.enable),
      useHelmCache: bool(helm?.useHelmCache, base.helm.useHelmCache),
      maxExpandedKeys: number(helm?.maxExpandedKeys, base.helm.maxExpandedKeys),
    },
    trace: bool(config.trace, base.trace),
  };
}

export function buildIndex(data: SchemaIndexData, settings: ProxySettings): SchemaIndex {
  return SchemaIndex.load(data, {
    sources: settings.sources,
    kubernetesVersion: settings.kubernetesVersion,
    crdCatalogUrl: settings.crdCatalogUrl,
    userSchemas: settings.schemas,
  });
}

function asObject(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function number(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function string(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function stringArray(value: unknown, fallback: string[]): string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string') ? (value as string[]) : fallback;
}

function stringRecord(value: unknown, fallback: Record<string, string>): Record<string, string> {
  const object = asObject(value);
  if (!object) return fallback;

  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(object)) if (typeof entry === 'string') result[key] = entry;
  return result;
}
