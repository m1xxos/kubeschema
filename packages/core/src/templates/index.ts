import { apiVersionOf, type SchemaIndex } from '../schema-index.js';
import { gvkKey, type GVK, type ResolvedRef } from '../types.js';
import { generateTemplate } from './generate.js';
import type { JsonSchema } from './schema.js';
import { DEFAULT_STYLE, type TemplateStyle } from './snippet.js';

export * from './generate.js';
export * from './schema.js';
export * from './snippet.js';

export interface CuratedTemplate {
  description?: string;
  body: string[];
}

export interface CuratedTemplateData {
  templates: Record<string, CuratedTemplate>;
}

export interface TemplateSuggestion {
  gvk: GVK;
  /** Completion label — the kind. */
  label: string;
  /** Completion detail — the apiVersion. */
  detail: string;
  /** LSP snippet text. */
  snippet: string;
  /** Curated templates are hand-written and rank above generated ones. */
  curated: boolean;
  description?: string;
}

export interface TemplateProviderOptions {
  index: SchemaIndex;
  curated?: CuratedTemplateData;
  style?: TemplateStyle;
}

/**
 * Supplies insertable resource skeletons.
 *
 * Everything here is synchronous and schema-free, because the list has to be produced the moment
 * a user opens completion in an empty buffer — fetching 4000 schemas to answer that is not an
 * option. Curated templates cover the kinds people actually write; the rest get a header
 * skeleton, which is enough to make the schema kick in and take over. {@link enrich} upgrades a
 * single suggestion once its schema is in hand, which is what a lazy `resolveCompletionItem` does.
 */
export class TemplateProvider {
  private readonly curated: Record<string, CuratedTemplate>;
  private readonly style: TemplateStyle;

  constructor(private readonly options: TemplateProviderOptions) {
    this.curated = options.curated?.templates ?? {};
    this.style = options.style ?? DEFAULT_STYLE;
  }

  /** One suggestion per known kind, curated ones first. */
  list(): TemplateSuggestion[] {
    const suggestions: TemplateSuggestion[] = [];

    for (const entry of this.options.index.allKinds()) {
      for (const ref of entry.refs) {
        suggestions.push(this.forRef(ref));
      }
    }

    return suggestions.sort(
      (a, b) => Number(b.curated) - Number(a.curated) || a.label.localeCompare(b.label),
    );
  }

  forGvk(gvk: GVK): TemplateSuggestion | undefined {
    const ref = this.options.index.lookup(gvk);
    return ref ? this.forRef(ref) : undefined;
  }

  /** Re-generate a suggestion with its schema available, filling in required fields. */
  enrich(suggestion: TemplateSuggestion, schema: JsonSchema): TemplateSuggestion {
    if (suggestion.curated) return suggestion;

    const generated = generateTemplate({
      gvk: suggestion.gvk,
      schema,
      style: this.style,
      clusterScoped: this.options.index.isClusterScoped(suggestion.gvk),
    });

    return { ...suggestion, snippet: generated.snippet };
  }

  private forRef(ref: ResolvedRef): TemplateSuggestion {
    const curated = this.curated[gvkKey(ref.gvk)];

    if (curated) {
      return {
        gvk: ref.gvk,
        label: ref.gvk.kind,
        detail: apiVersionOf(ref.gvk),
        snippet: `${curated.body.join('\n')}\n$0`,
        curated: true,
        description: curated.description,
      };
    }

    const generated = generateTemplate({
      gvk: ref.gvk,
      style: this.style,
      clusterScoped: this.options.index.isClusterScoped(ref.gvk),
    });

    return {
      gvk: ref.gvk,
      label: generated.label,
      detail: generated.detail,
      snippet: generated.snippet,
      curated: false,
    };
  }
}
