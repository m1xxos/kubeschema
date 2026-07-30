import { readFileSync, statSync } from 'node:fs';

import * as vscode from 'vscode';

/** Files above this are not hand-written manifests; reading them synchronously would stall. */
const MAX_UNOPENED_BYTES = 2 * 1024 * 1024;

/**
 * Text for a document URI, synchronously.
 *
 * The schema request path cannot await anything, so an open editor buffer is the only reliable
 * source. The language server does occasionally ask about files that are not open (it validates
 * across a workspace), and for those a bounded synchronous read is the pragmatic fallback.
 */
export function getTextSync(uriString: string): string | undefined {
  const open = vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === uriString);
  if (open) return open.getText();

  let uri: vscode.Uri;
  try {
    uri = vscode.Uri.parse(uriString);
  } catch {
    return undefined;
  }
  if (uri.scheme !== 'file') return undefined;

  try {
    if (statSync(uri.fsPath).size > MAX_UNOPENED_BYTES) return undefined;
    return readFileSync(uri.fsPath, 'utf8');
  } catch {
    return undefined;
  }
}
