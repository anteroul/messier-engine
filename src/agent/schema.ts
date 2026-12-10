// The JSON Schema subset agent tools are described with: what every provider (Anthropic, OpenAI-compatible, Gemini)
// and MCP client accepts. No unions, no nullables: optional properties are left out, and a value that clears
// something is an empty string. Inputs are validated against these schemas before a tool runs, since a model's
// arguments are never trusted as they come.

export type Schema = ObjectSchema | ArraySchema | StringSchema | NumberSchema | BooleanSchema;

export interface ObjectSchema {
  type: 'object';
  description?: string;
  properties: Record<string, Schema>;
  required?: string[];
  /** Always false: unknown properties are errors, so a model can't invent fields. */
  additionalProperties: false;
}

export interface ArraySchema {
  type: 'array';
  description?: string;
  items: Schema;
  minItems?: number;
  maxItems?: number;
}

export interface StringSchema {
  type: 'string';
  description?: string;
  enum?: string[];
}

export interface NumberSchema {
  type: 'number' | 'integer';
  description?: string;
  minimum?: number;
  maximum?: number;
}

export interface BooleanSchema {
  type: 'boolean';
  description?: string;
}

export const object = (properties: Record<string, Schema>, required: string[] = [], description?: string): ObjectSchema => ({
  type: 'object',
  ...(description ? { description } : {}),
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

export const string = (description?: string, values?: readonly string[]): StringSchema => ({
  type: 'string',
  ...(description ? { description } : {}),
  ...(values ? { enum: [...values] } : {}),
});

export const number = (description?: string, minimum?: number, maximum?: number): NumberSchema => ({
  type: 'number',
  ...(description ? { description } : {}),
  ...(minimum !== undefined ? { minimum } : {}),
  ...(maximum !== undefined ? { maximum } : {}),
});

export const integer = (description?: string, minimum?: number, maximum?: number): NumberSchema => ({
  ...number(description, minimum, maximum),
  type: 'integer',
});

export const boolean = (description?: string): BooleanSchema => ({ type: 'boolean', ...(description ? { description } : {}) });

export const array = (items: Schema, description?: string, minItems?: number, maxItems?: number): ArraySchema => ({
  type: 'array',
  ...(description ? { description } : {}),
  items,
  ...(minItems !== undefined ? { minItems } : {}),
  ...(maxItems !== undefined ? { maxItems } : {}),
});

/** A fixed-length list of numbers: a vector or a color. */
export const tuple = (length: number, description?: string, minimum?: number, maximum?: number): ArraySchema =>
  array(number(undefined, minimum, maximum), description, length, length);

/**
 * Checks `value` against `schema` and returns what's wrong, one message per problem (empty when it's valid). Paths in
 * messages read like `position[1]` or `sky.mode`.
 */
export function validate(schema: Schema, value: unknown, path = ''): string[] {
  const at = path || 'the input';
  switch (schema.type) {
    case 'object': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return [`${at} must be an object`];
      const errors: string[] = [];
      const v = value as Record<string, unknown>;
      for (const key of schema.required ?? []) if (v[key] === undefined) errors.push(`${join(path, key)} is required`);
      for (const [key, x] of Object.entries(v)) {
        if (x === undefined) continue;
        const sub = schema.properties[key];
        if (!sub) {
          const known = Object.keys(schema.properties);
          errors.push(`${join(path, key)} is not a known property${known.length ? ` (known: ${known.join(', ')})` : ''}`);
          continue;
        }
        errors.push(...validate(sub, x, join(path, key)));
      }
      return errors;
    }
    case 'array': {
      if (!Array.isArray(value)) return [`${at} must be an array`];
      if (schema.minItems !== undefined && schema.minItems === schema.maxItems && value.length !== schema.minItems) {
        return [`${at} must have exactly ${schema.minItems} items`];
      }
      if (schema.minItems !== undefined && value.length < schema.minItems) return [`${at} must have at least ${schema.minItems} items`];
      if (schema.maxItems !== undefined && value.length > schema.maxItems) return [`${at} must have at most ${schema.maxItems} items`];
      return value.flatMap((x, i) => validate(schema.items, x, `${path}[${i}]`));
    }
    case 'string':
      if (typeof value !== 'string') return [`${at} must be a string`];
      if (schema.enum && !schema.enum.includes(value)) return [`${at} must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}`];
      return [];
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return [`${at} must be a finite number`];
      if (schema.type === 'integer' && !Number.isInteger(value)) return [`${at} must be a whole number`];
      if (schema.minimum !== undefined && value < schema.minimum) return [`${at} must be at least ${schema.minimum}`];
      if (schema.maximum !== undefined && value > schema.maximum) return [`${at} must be at most ${schema.maximum}`];
      return [];
    }
    case 'boolean':
      return typeof value === 'boolean' ? [] : [`${at} must be true or false`];
  }
}

const join = (path: string, key: string) => (path ? `${path}.${key}` : key);

/** The schema as Gemini's function declarations take it: an OpenAPI subset, without `additionalProperties`. */
export function toGeminiSchema(schema: Schema): Record<string, unknown> {
  switch (schema.type) {
    case 'object':
      return {
        type: 'object',
        ...(schema.description ? { description: schema.description } : {}),
        properties: Object.fromEntries(Object.entries(schema.properties).map(([k, s]) => [k, toGeminiSchema(s)])),
        ...(schema.required ? { required: schema.required } : {}),
      };
    case 'array':
      return { ...schema, items: toGeminiSchema(schema.items) };
    default:
      return { ...schema };
  }
}
