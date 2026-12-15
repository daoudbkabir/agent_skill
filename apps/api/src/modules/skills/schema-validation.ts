const TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const KEYWORDS = new Set([
  "type", "properties", "required", "items", "additionalProperties", "enum",
  "minLength", "maxLength", "minimum", "maximum", "minItems", "maxItems"
]);

export function validateJsonSchemaDefinition(schema: Record<string, unknown>, path: string): void {
  for (const key of Object.keys(schema)) if (!KEYWORDS.has(key)) throw new Error(`${path} contains unsupported JSON Schema keyword '${key}'.`);
  if (typeof schema.type !== "string" || !TYPES.has(schema.type)) throw new Error(`${path}.type must be a supported JSON Schema type.`);
  if (schema.type === "object") {
    if (schema.properties !== undefined) {
      if (!schema.properties || typeof schema.properties !== "object" || Array.isArray(schema.properties)) {
        throw new Error(`${path}.properties must be an object.`);
      }
      for (const [name, definition] of Object.entries(schema.properties)) {
        if (!definition || typeof definition !== "object" || Array.isArray(definition)) {
          throw new Error(`${path}.properties.${name} must be a schema object.`);
        }
        validateJsonSchemaDefinition(definition as Record<string, unknown>, `${path}.properties.${name}`);
      }
    }
    if (schema.required !== undefined &&
        (!Array.isArray(schema.required) || schema.required.some((name) => typeof name !== "string"))) {
      throw new Error(`${path}.required must be an array of property names.`);
    }
    if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") {
      throw new Error(`${path}.additionalProperties must be a boolean.`);
    }
  }
  if (schema.type === "array") {
    if (!schema.items || typeof schema.items !== "object" || Array.isArray(schema.items)) {
      throw new Error(`${path}.items must be a schema object.`);
    }
    validateJsonSchemaDefinition(schema.items as Record<string, unknown>, `${path}.items`);
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.length)) {
    throw new Error(`${path}.enum must be a non-empty array.`);
  }
  for (const keyword of ["minLength", "maxLength", "minItems", "maxItems"] as const) {
    if (schema[keyword] !== undefined && (!Number.isSafeInteger(schema[keyword]) || Number(schema[keyword]) < 0)) {
      throw new Error(`${path}.${keyword} must be a non-negative integer.`);
    }
  }
  for (const keyword of ["minimum", "maximum"] as const) {
    if (schema[keyword] !== undefined && typeof schema[keyword] !== "number") throw new Error(`${path}.${keyword} must be numeric.`);
  }
}

export function assertJsonSchema(schema: Record<string, unknown>, value: unknown, path = "$"): void {
  const type = schema.type;
  const matches = type === "null" ? value === null
    : type === "array" ? Array.isArray(value)
    : type === "object" ? value !== null && typeof value === "object" && !Array.isArray(value)
    : type === "integer" ? Number.isInteger(value)
    : type === "number" ? typeof value === "number" && Number.isFinite(value)
    : typeof value === type;
  if (!matches) throw new Error(`${path} does not match JSON Schema type '${String(type)}'.`);
  if (schema.enum && !(schema.enum as unknown[]).some((item) => JSON.stringify(item) === JSON.stringify(value))) {
    throw new Error(`${path} is not an allowed enum value.`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < Number(schema.minLength)) throw new Error(`${path} is shorter than minLength.`);
    if (schema.maxLength !== undefined && value.length > Number(schema.maxLength)) throw new Error(`${path} exceeds maxLength.`);
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < Number(schema.minimum)) throw new Error(`${path} is below minimum.`);
    if (schema.maximum !== undefined && value > Number(schema.maximum)) throw new Error(`${path} exceeds maximum.`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < Number(schema.minItems)) throw new Error(`${path} has fewer than minItems.`);
    if (schema.maxItems !== undefined && value.length > Number(schema.maxItems)) throw new Error(`${path} exceeds maxItems.`);
    const itemSchema = schema.items as Record<string, unknown>;
    value.forEach((item, index) => assertJsonSchema(itemSchema, item, `${path}[${index}]`));
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    const required = (schema.required as string[] | undefined) ?? [];
    for (const name of required) if (!(name in object)) throw new Error(`${path}.${name} is required.`);
    const properties = (schema.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
    if (schema.additionalProperties === false) {
      for (const name of Object.keys(object)) if (!(name in properties)) throw new Error(`${path}.${name} is not allowed.`);
    }
    for (const [name, definition] of Object.entries(properties)) {
      if (name in object) assertJsonSchema(definition, object[name], `${path}.${name}`);
    }
  }
}
