/** The subset of JSON Schema the template generator understands. */
export interface JsonSchema {
  $ref?: string;
  type?: string | string[];
  description?: string;
  default?: unknown;
  const?: unknown;
  enum?: unknown[];
  pattern?: string;
  format?: string;
  minimum?: number;
  required?: string[];
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema | JsonSchema[];
  additionalProperties?: boolean | JsonSchema;
  allOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  definitions?: Record<string, JsonSchema>;
  $defs?: Record<string, JsonSchema>;
  'x-kubernetes-preserve-unknown-fields'?: boolean;
  'x-kubernetes-int-or-string'?: boolean;
}

/**
 * Follow a local `$ref` and flatten single-branch composites.
 *
 * Only same-document pointers are resolved: CRDs-catalog schemas are self-contained, and core
 * schemas are read out of `_definitions.json` where every `$ref` is internal too. A remote ref
 * would need I/O, which template generation deliberately does not do.
 */
export function deref(schema: JsonSchema | undefined, root: JsonSchema, depth = 0): JsonSchema | undefined {
  if (!schema || depth > 10) return schema;

  if (schema.$ref?.startsWith('#/')) {
    const target = pointerLookup(root, schema.$ref.slice(1));
    if (!target) return undefined;
    const { $ref: _ref, ...rest } = schema;
    return deref({ ...target, ...rest }, root, depth + 1);
  }

  // `allOf` with a single branch is a common way to attach a description to a $ref.
  if (schema.allOf?.length === 1) {
    const merged = deref(schema.allOf[0], root, depth + 1);
    const { allOf: _allOf, ...rest } = schema;
    return merged ? { ...merged, ...rest } : rest;
  }

  // For a union, the first branch is the best guess a template can make.
  const branches = schema.oneOf ?? schema.anyOf;
  if (branches?.length && !schema.type && !schema.properties) {
    const first = deref(branches[0], root, depth + 1);
    if (first) {
      const { oneOf: _oneOf, anyOf: _anyOf, ...rest } = schema;
      return { ...first, ...rest };
    }
  }

  return schema;
}

export function typeOf(schema: JsonSchema): string | undefined {
  if (Array.isArray(schema.type)) return schema.type.find((t) => t !== 'null');
  if (schema.type) return schema.type;
  if (schema.properties) return 'object';
  if (schema.items) return 'array';
  if (schema.enum?.length) return typeof schema.enum[0];
  return undefined;
}

export function itemSchema(schema: JsonSchema): JsonSchema | undefined {
  return Array.isArray(schema.items) ? schema.items[0] : schema.items;
}

/** True for schemas that accept arbitrary content, where recursing would produce noise. */
export function isFreeForm(schema: JsonSchema): boolean {
  if (schema['x-kubernetes-preserve-unknown-fields']) return true;
  return typeOf(schema) === 'object' && !schema.properties;
}

function pointerLookup(root: JsonSchema, pointer: string): JsonSchema | undefined {
  let current: unknown = root;

  for (const rawSegment of pointer.split('/').slice(1)) {
    if (current === undefined || current === null) return undefined;
    const segment = rawSegment.replace(/~1/g, '/').replace(/~0/g, '~');
    current = (current as Record<string, unknown>)[segment];
  }

  return typeof current === 'object' && current !== null ? (current as JsonSchema) : undefined;
}
