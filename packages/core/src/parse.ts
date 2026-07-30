import { isCollection, isMap, isScalar, parseAllDocuments, visit, type Document } from 'yaml';
import type { DocInfo, FileAnalysis, GVK } from './types.js';

/**
 * Split a YAML text into sub-documents and pull out apiVersion/kind, without parsing YAML.
 *
 * This is the hot path: it runs on every `custom/schema/request`, which the language server
 * issues on every validation, completion and hover. It must stay O(n) over lines with no
 * allocation per key, and it must tolerate a half-typed buffer.
 *
 * `apiVersion:` and `kind:` are matched **only at column 0**. That is what distinguishes a
 * real resource field from a nested one (`spec.template.kind`, `sourceRef.kind`, …), and it
 * also makes block scalars safe for free: block scalar content is always indented deeper than
 * its parent key, so nothing inside one can sit at column 0.
 */
export function scanDocumentsFast(text: string): FileAnalysis {
  const docs: DocInfo[] = [];
  const lines = splitLines(stripBom(text));

  let current = newDoc(0, 0);
  let sawContent = false;

  const flush = (endLine: number): void => {
    current.endLine = endLine;
    current.isEmpty = !sawContent;
    current.gvk = current.apiVersion ? normalizeApiVersion(current.apiVersion, current.kind) : undefined;
    docs.push(current);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (isDirectivesEnd(line)) {
      // `---` opens a document. A leading one before any content is not a separator, it is
      // just the start of the first document, so do not emit an empty document for it.
      if (sawContent || docs.length > 0) {
        flush(i - 1);
        current = newDoc(docs.length, i + 1);
        sawContent = false;
      } else {
        current.startLine = i + 1;
      }
      continue;
    }

    if (isDocumentEnd(line)) {
      flush(i);
      current = newDoc(docs.length, i + 1);
      sawContent = false;
      continue;
    }

    if (line.includes('{{')) current.hasBraces = true;
    if (!current.hasSubstitution && SUBSTITUTION_RE.test(line)) current.hasSubstitution = true;

    if (!isBlankOrComment(line)) {
      sawContent = true;

      if (current.apiVersion === undefined && line.startsWith('apiVersion:')) {
        current.apiVersion = extractScalar(line, 'apiVersion:'.length);
      } else if (current.kind === undefined && line.startsWith('kind:')) {
        current.kind = extractScalar(line, 'kind:'.length);
      }
    }
  }

  flush(lines.length - 1);

  return { docs, parseFailed: false };
}

/**
 * Same contract as {@link scanDocumentsFast}, but via a real YAML parse.
 *
 * `parseAllDocuments` never throws — errors land on `doc.errors` — and it still yields partial
 * maps for a half-typed buffer, so this is safe on a live document. It is an order of magnitude
 * slower, so it is reserved for the template provider, the "show resolved schema" command and
 * the coverage tool, where correctness beats latency.
 */
export function scanDocumentsAccurate(text: string): FileAnalysis {
  const clean = stripBom(text);
  const lines = splitLines(clean);
  const docs: DocInfo[] = [];
  let parseFailed = false;

  let parsed;
  try {
    parsed = parseAllDocuments(clean, { logLevel: 'silent', keepSourceTokens: false });
  } catch {
    return { ...scanDocumentsFast(text), parseFailed: true };
  }

  for (let i = 0; i < parsed.length; i++) {
    const doc = parsed[i]!;
    if (doc.errors.length > 0) parseFailed = true;

    const [startOffset, , endOffset] = doc.range ?? [0, 0, clean.length];
    const startLine = offsetToLine(clean, startOffset);
    const endLine = offsetToLine(clean, Math.max(startOffset, endOffset - 1));
    const body = lines.slice(startLine, endLine + 1).join('\n');

    const info = newDoc(i, startLine);
    info.endLine = endLine;
    info.hasBraces = body.includes('{{');
    info.hasSubstitution = SUBSTITUTION_RE.test(body);
    info.isEmpty = doc.contents == null;
    // Per-document, because one templated document must not disqualify its neighbours.
    info.parseFailed = doc.errors.length > 0;
    info.templated = info.hasBraces && (info.parseFailed || hasStructuralBraces(doc, clean));

    if (isMap(doc.contents)) {
      info.apiVersion = topLevelString(doc, 'apiVersion');
      info.kind = topLevelString(doc, 'kind');
    }
    info.gvk = info.apiVersion ? normalizeApiVersion(info.apiVersion, info.kind) : undefined;

    docs.push(info);
  }

  if (docs.length === 0) docs.push({ ...newDoc(0, 0), endLine: Math.max(0, lines.length - 1), isEmpty: true });

  return { docs, parseFailed };
}

/** The sub-document containing a given 0-based line, for cursor-aware features. */
export function docAtLine(analysis: FileAnalysis, line: number): DocInfo | undefined {
  return (
    analysis.docs.find((doc) => line >= doc.startLine && line <= doc.endLine) ??
    analysis.docs[analysis.docs.length - 1]
  );
}

/**
 * `apps/v1` -> `{group:'apps', version:'v1'}`; `v1` -> `{group:'', version:'v1'}`.
 *
 * The core-group case is exactly what redhat.vscode-yaml's own auto-detect gets wrong
 * (`const [g, v] = apiVersion.split('/'); if (!g || !v) return;` drops every `v1` resource),
 * so it is called out here on purpose.
 *
 * Returns undefined for templated values — `{{ .Values.x }}` and `${VAR}` are not GVKs.
 */
export function normalizeApiVersion(apiVersion: string, kind: string | undefined): GVK | undefined {
  if (!kind) return undefined;
  if (!apiVersion || apiVersion.includes('{{') || apiVersion.includes('${')) return undefined;
  if (kind.includes('{{') || kind.includes('${')) return undefined;

  const slash = apiVersion.indexOf('/');
  if (slash === -1) return { group: '', version: apiVersion, kind };

  // More than one slash is not a valid apiVersion.
  if (apiVersion.indexOf('/', slash + 1) !== -1) return undefined;

  const group = apiVersion.slice(0, slash);
  const version = apiVersion.slice(slash + 1);
  if (!group || !version) return undefined;
  return { group, version, kind };
}

/**
 * True when `{{` is part of the document's structure rather than the contents of a string.
 *
 * Parse errors alone are not enough: `name: {{ .Release.Name }}` parses cleanly, because YAML
 * reads `{{ … }}` as a nested flow mapping. It is still a Helm template, and validating it would
 * report "expected string, got object" on a field the user never wrote wrong.
 *
 * Going through the AST rather than matching text is what keeps quoted values and block scalars
 * safe — `ca: '{{ index . "ca.crt" }}'` is a string node, and a Grafana dashboard's embedded JSON
 * with `{{instance}}` in it is one too. Only a *collection* whose source starts with `{{` means
 * the braces are load-bearing YAML.
 */
function hasStructuralBraces(doc: Document.Parsed, text: string): boolean {
  let found = false;

  visit(doc, (_key, node) => {
    if (found) return visit.BREAK;
    if (!isCollection(node) || !node.flow || !node.range) return undefined;
    if (text.startsWith('{{', node.range[0])) {
      found = true;
      return visit.BREAK;
    }
    return undefined;
  });

  return found;
}

const SUBSTITUTION_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/;

function newDoc(index: number, startLine: number): DocInfo {
  return {
    index,
    startLine,
    endLine: startLine,
    hasBraces: false,
    hasSubstitution: false,
    isEmpty: true,
  };
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function splitLines(text: string): string[] {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.endsWith('\r')) lines[i] = line.slice(0, -1);
  }
  return lines;
}

/** `---` at column 0, optionally followed by a comment. */
function isDirectivesEnd(line: string): boolean {
  if (!line.startsWith('---')) return false;
  const rest = line.slice(3).trim();
  return rest === '' || rest.startsWith('#');
}

/** `...` at column 0, optionally followed by a comment. */
function isDocumentEnd(line: string): boolean {
  if (!line.startsWith('...')) return false;
  const rest = line.slice(3).trim();
  return rest === '' || rest.startsWith('#');
}

function isBlankOrComment(line: string): boolean {
  const trimmed = line.trim();
  return trimmed === '' || trimmed.startsWith('#');
}

/** Read the scalar after `key:`, stripping quotes and a trailing comment. */
function extractScalar(line: string, from: number): string | undefined {
  let value = line.slice(from).trim();
  if (value === '') return undefined;

  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const end = value.indexOf(quote, 1);
    return end === -1 ? value.slice(1) : value.slice(1, end);
  }

  const hash = value.indexOf(' #');
  if (hash !== -1) value = value.slice(0, hash).trim();
  return value === '' ? undefined : value;
}

function offsetToLine(text: string, offset: number): number {
  let line = 0;
  const limit = Math.min(offset, text.length);
  for (let i = 0; i < limit; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function topLevelString(doc: { get(key: string): unknown }, key: string): string | undefined {
  const node = doc.get(key);
  const value = isScalar(node) ? node.value : node;
  return typeof value === 'string' && value !== '' ? value : undefined;
}
