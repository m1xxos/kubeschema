import { minimatch } from 'minimatch';
import * as vscode from 'vscode';

export interface KubeschemaConfig {
  enable: boolean;
  ignore: string[];
  skipGoTemplates: boolean;
  kubernetesVersion: string;
  sources: { core: boolean; crdCatalog: boolean; extras: boolean };
  crdCatalogUrl: string;
  schemas: Record<string, string>;
  templatesEnabled: boolean;
  templateSequenceIndent: boolean;
  autoSuggest: boolean;
  statusBarEnabled: boolean;
  trace: 'off' | 'messages' | 'verbose';
  helm: HelmConfig;
}

export interface HelmConfig {
  enable: boolean;
  useHelmCache: boolean;
  /** Largest values object whose defaults are written out on accepting its key. */
  maxExpandedKeys: number;
  /** Glob -> chart reference, for values files nothing in the workspace points at. */
  values: Record<string, string>;
}

export function readConfig(scope?: vscode.Uri): KubeschemaConfig {
  const config = vscode.workspace.getConfiguration('kubeschema', scope);

  return {
    enable: config.get('enable', true),
    ignore: config.get('ignore', []),
    skipGoTemplates: config.get('skipGoTemplates', true),
    kubernetesVersion: config.get('kubernetesVersion', ''),
    sources: {
      core: config.get('sources.core', true),
      crdCatalog: config.get('sources.crdCatalog', true),
      extras: config.get('sources.extras', true),
    },
    crdCatalogUrl: config.get('crdCatalogUrl', ''),
    schemas: config.get('schemas', {}),
    templatesEnabled: config.get('templates.enable', true),
    templateSequenceIndent: config.get('templates.style.sequenceIndent', false),
    autoSuggest: config.get('autoSuggest', true),
    statusBarEnabled: config.get('statusBar.enable', true),
    trace: config.get('trace', 'off'),
    helm: {
      enable: config.get('helm.enable', true),
      useHelmCache: config.get('helm.useHelmCache', true),
      maxExpandedKeys: config.get('helm.maxExpandedKeys', 12),
      values: config.get('helm.values', {}),
    },
  };
}

/**
 * Matches a document URI against the user's ignore globs.
 *
 * Globs are matched against the workspace-relative path when the file is inside a folder, and
 * against the full filesystem path otherwise, so both `**​/charts/**` and an absolute path work.
 */
export function createIgnoreMatcher(patterns: string[]): (uri: string) => boolean {
  if (patterns.length === 0) return () => false;

  return (uriString: string): boolean => {
    let uri: vscode.Uri;
    try {
      uri = vscode.Uri.parse(uriString);
    } catch {
      return false;
    }
    if (uri.scheme !== 'file') return false;

    const relative = vscode.workspace.asRelativePath(uri, false);
    return patterns.some(
      (pattern) => minimatch(relative, pattern, { dot: true }) || minimatch(uri.fsPath, pattern, { dot: true }),
    );
  };
}
