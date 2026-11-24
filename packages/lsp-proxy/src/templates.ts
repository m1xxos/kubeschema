import { docAtLine, scanDocumentsFast, TemplateProvider, type SchemaIndex, type TemplateSuggestion } from '@kubeschema/core';
import curated from '@kubeschema/core/data/templates.json';

interface Position {
  line: number;
  character: number;
}

export interface CompletionParams {
  textDocument: { uri: string };
  position: Position;
}

export class ResourceTemplates {
  private suggestions?: TemplateSuggestion[];

  constructor(private readonly index: SchemaIndex) {}

  complete(text: string, position: Position) {
    const lines = text.split(/\r?\n/);
    const line = lines[position.line];
    if (line === undefined || !/^(?:[A-Za-z0-9]+|[ \t]*)$/.test(line) || position.character > line.length) return [];

    const doc = docAtLine(scanDocumentsFast(text), position.line);
    if (!doc || position.line < doc.startLine || position.line > doc.endLine) return [];
    for (let i = doc.startLine; i <= doc.endLine; i++) {
      if (i !== position.line && !/^\s*(?:#.*)?$/.test(lines[i]!)) return [];
    }

    this.suggestions ??= new TemplateProvider({ index: this.index, curated }).list();
    const prefix = line.slice(0, position.character).trim().toLowerCase();
    const range = {
      start: { line: position.line, character: 0 },
      end: { line: position.line, character: line.length },
    };
    return this.suggestions.filter((item) => item.label.toLowerCase().startsWith(prefix)).map((item) => ({
      label: item.label,
      detail: item.detail,
      documentation: item.description,
      kind: 15, // CompletionItemKind.Snippet
      insertTextFormat: 2,
      sortText: (item.curated ? '0' : '1') + item.label,
      textEdit: { range, newText: item.snippet },
    }));
  }
}
