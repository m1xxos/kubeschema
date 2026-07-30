import { TextDocument } from 'vscode-languageserver-textdocument';

interface DidOpenParams {
  textDocument: { uri: string; languageId: string; version: number; text: string };
}

interface DidChangeParams {
  textDocument: { uri: string; version: number };
  contentChanges: Array<{ range?: { start: Position; end: Position }; text: string }>;
}

interface Position {
  line: number;
  character: number;
}

interface DidCloseParams {
  textDocument: { uri: string };
}

/**
 * Keeps our own copy of every open buffer.
 *
 * The proxy has to answer `custom/schema/request` with the *current* text, and the language
 * server asks for it as part of resolving a document it has already been told about — so we need
 * the text before the request arrives, not on demand. Changes are applied incrementally because
 * that is what editors actually send; assuming full-text sync silently corrupts the mirror.
 */
export class DocumentMirror {
  private readonly documents = new Map<string, TextDocument>();

  constructor(private readonly maxBytes = 4 * 1024 * 1024) {}

  didOpen(params: DidOpenParams): void {
    const { uri, languageId, version, text } = params.textDocument;
    if (text.length > this.maxBytes) return;
    this.documents.set(uri, TextDocument.create(uri, languageId, version, text));
  }

  didChange(params: DidChangeParams): void {
    const existing = this.documents.get(params.textDocument.uri);
    if (!existing) return;

    const updated = TextDocument.update(existing, params.contentChanges, params.textDocument.version);
    if (updated.getText().length > this.maxBytes) {
      this.documents.delete(params.textDocument.uri);
      return;
    }
    this.documents.set(params.textDocument.uri, updated);
  }

  didClose(params: DidCloseParams): void {
    this.documents.delete(params.textDocument.uri);
  }

  getText(uri: string): string | undefined {
    return this.documents.get(uri)?.getText();
  }

  get size(): number {
    return this.documents.size;
  }
}
