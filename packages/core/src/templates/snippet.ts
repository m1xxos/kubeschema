export interface TemplateStyle {
  /** Spaces per level. */
  indent: number;
  /**
   * Whether list items are indented under their key.
   *
   * ```yaml
   * # false (kubernetes-yaml-formatter style)   # true (prettier style)
   * parentRefs:                                 parentRefs:
   * - name: gw                                    - name: gw
   * ```
   */
  sequenceIndent: boolean;
}

export const DEFAULT_STYLE: TemplateStyle = { indent: 2, sequenceIndent: false };

/**
 * Builds an LSP snippet, keeping indentation and tab-stop numbering in one place.
 *
 * Snippet syntax is shared by VSCode and Zed, so a template generated here renders identically in
 * both. `$` and `}` are the only characters that need escaping in literal text.
 */
export class SnippetBuilder {
  private readonly lines: string[] = [];
  private tabStop = 0;

  constructor(private readonly style: TemplateStyle = DEFAULT_STYLE) {}

  /** `key: value` at the given depth. */
  keyValue(depth: number, key: string, value: string): this {
    this.lines.push(`${this.pad(depth)}${key}: ${value}`);
    return this;
  }

  /** `key:` with children on following lines. */
  key(depth: number, key: string): this {
    this.lines.push(`${this.pad(depth)}${key}:`);
    return this;
  }

  comment(depth: number, text: string): this {
    this.lines.push(`${this.pad(depth)}# ${text}`);
    return this;
  }

  /**
   * Opens a list item. Returns the depth its sibling keys should use — which is the caller's
   * depth when sequences are not indented, and one deeper when they are.
   */
  itemStart(depth: number, firstKey: string, value: string): number {
    const itemDepth = this.style.sequenceIndent ? depth + 1 : depth;
    this.lines.push(`${this.pad(itemDepth)}- ${firstKey}: ${value}`);
    // Keys after the dash line up past the `- `, which is two columns wide.
    return itemDepth + (2 / this.style.indent);
  }

  /** Continuation key inside the list item opened by {@link itemStart}. */
  itemKey(depth: number, key: string, value: string): this {
    this.lines.push(`${this.padFractional(depth)}${key}: ${value}`);
    return this;
  }

  itemKeyOnly(depth: number, key: string): this {
    this.lines.push(`${this.padFractional(depth)}${key}:`);
    return this;
  }

  /** Scalar list item, e.g. `- ^eth[0-9]+`. */
  scalarItem(depth: number, value: string): this {
    const itemDepth = this.style.sequenceIndent ? depth + 1 : depth;
    this.lines.push(`${this.pad(itemDepth)}- ${value}`);
    return this;
  }

  /** `${N:text}` — an editable placeholder. */
  placeholder(text: string): string {
    return `\${${++this.tabStop}:${escapeSnippet(text)}}`;
  }

  /** `${N|a,b,c|}` — a dropdown of fixed options. */
  choice(options: readonly string[]): string {
    if (options.length === 0) return this.placeholder('');
    if (options.length === 1) return escapeSnippet(String(options[0]));
    return `\${${++this.tabStop}|${options.map((o) => escapeChoice(String(o))).join(',')}|}`;
  }

  /** `$N` — a bare stop, used to revisit a value entered earlier. */
  mirror(stop: number): string {
    return `$${stop}`;
  }

  /** Number of the stop most recently allocated, for mirroring. */
  get lastStop(): number {
    return this.tabStop;
  }

  build(): string {
    // `$0` is where the cursor lands once the user tabs through everything else.
    return `${this.lines.join('\n')}\n$0`;
  }

  get lineCount(): number {
    return this.lines.length;
  }

  private pad(depth: number): string {
    return ' '.repeat(Math.max(0, Math.round(depth * this.style.indent)));
  }

  /** Depths from {@link itemStart} can be fractional when indent is not 2. */
  private padFractional(depth: number): string {
    return ' '.repeat(Math.max(0, Math.round(depth * this.style.indent)));
  }
}

export function escapeSnippet(text: string): string {
  return text.replace(/([\\$}])/g, '\\$1');
}

function escapeChoice(text: string): string {
  return escapeSnippet(text).replace(/,/g, '\\,').replace(/\|/g, '\\|');
}
