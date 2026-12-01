import type { JsonSchema } from '../../types.js';
import { findMatching, parseImports, parseLiteralValue, parseStringLiteral, skipWhitespace, splitTopLevel } from './code.js';
import type { SourceLoader } from './source.js';
import { exampleFromSchema } from './examples.js';

export { exampleFromSchema };

/**
 * Intérprete estático de schemas Zod (v3 y v4). No ejecuta código: lee las
 * declaraciones `const x = z.object({...})` (en el mismo archivo o importadas)
 * y las traduce a JSON Schema para generar ejemplos y documentación.
 */

const MAX_DEPTH = 6;

const STRING_FORMATS: Record<string, string> = {
  email: 'email',
  uuid: 'uuid',
  guid: 'uuid',
  url: 'uri',
  httpUrl: 'uri',
  datetime: 'date-time',
  date: 'date',
  time: 'time',
  ipv4: 'ipv4',
  ipv6: 'ipv6',
  cuid: 'cuid',
  cuid2: 'cuid2',
  ulid: 'ulid',
  nanoid: 'nanoid',
  jwt: 'jwt',
  e164: 'e164',
  base64: 'byte',
};

const IGNORED_RECEIVERS = new Set(['JSON', 'Date', 'Number', 'Math', 'URL', 'Intl', 'BigInt']);

export interface Segment {
  name: string;
  args: string | null;
}

interface Interpreted {
  schema: JsonSchema;
  optional: boolean;
}

interface Context {
  filePath: string;
  loader: SourceLoader;
  depth: number;
}

/** Encuentra el `>` que cierra el `<` en `openIndex`, balanceando genéricos anidados y pares `{...}`/`(...)`. */
export function findMatchingAngle(code: string, openIndex: number): number {
  if (code[openIndex] !== '<') return -1;
  let angle = 0;
  for (let i = openIndex; i < code.length; i++) {
    const ch = code[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      i = findStringEnd(code, i);
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[') {
      const end = findMatching(code, i);
      if (end === -1) return -1;
      i = end;
      continue;
    }
    if (ch === '<') angle++;
    else if (ch === '>' && code[i - 1] !== '=') {
      angle--;
      if (angle === 0) return i;
    }
  }
  return -1;
}

export function parseChain(expression: string): Segment[] | null {
  const code = expression.trim();
  const segments: Segment[] = [];
  let i = 0;

  while (i < code.length) {
    i = skipWhitespace(code, i);
    const ident = /^[A-Za-z_$][\w$]*/.exec(code.slice(i));
    if (!ident) break;
    i += ident[0].length;
    let j = skipWhitespace(code, i);

    // Genéricos (incluidos anidados como `Joi.object<Record<string, unknown>>(...)`).
    if (code[j] === '<') {
      const close = findMatchingAngle(code, j);
      if (close !== -1 && code[skipWhitespace(code, close + 1)] === '(') j = skipWhitespace(code, close + 1);
    }

    let args: string | null = null;
    if (code[j] === '(') {
      const end = findMatching(code, j);
      if (end === -1) return null;
      args = code.slice(j + 1, end);
      i = end + 1;
    }
    segments.push({ name: ident[0], args });

    j = skipWhitespace(code, i);
    if (code[j] === '?' && code[j + 1] === '.') j++;
    if (code[j] !== '.') break;
    i = j + 1;
  }

  return segments.length > 0 ? segments : null;
}

function literalSchema(value: unknown): JsonSchema {
  const type = typeof value;
  if (type === 'string') return { type: 'string', enum: [value] };
  if (type === 'number') return { type: 'number', enum: [value] };
  if (type === 'boolean') return { type: 'boolean', enum: [value] };
  return { enum: [value] };
}

function markOptional(result: Interpreted): Interpreted {
  return { ...result, optional: true };
}

async function interpretBase(segment: Segment, ctx: Context): Promise<Interpreted | null> {
  const args = segment.args ?? '';
  const plain = (schema: JsonSchema): Interpreted => ({ schema, optional: false });

  switch (segment.name) {
    case 'string':
      return plain({ type: 'string' });
    case 'number':
      return plain({ type: 'number' });
    case 'int':
    case 'int32':
    case 'bigint':
      return plain({ type: 'integer' });
    case 'boolean':
      return plain({ type: 'boolean' });
    case 'date':
      return plain({ type: 'string', format: 'date-time', 'x-date-object': true });
    case 'literal': {
      const value = parseLiteralValue(args);
      return plain(value === undefined ? {} : literalSchema(value));
    }
    case 'enum': {
      const first = splitTopLevel(args)[0] ?? '';
      const value = parseLiteralValue(first);
      if (Array.isArray(value)) return plain({ type: 'string', enum: value });
      if (value && typeof value === 'object') return plain({ type: 'string', enum: Object.values(value) });
      return plain({ type: 'string' });
    }
    case 'nativeEnum':
      return plain({ type: 'string' });
    case 'object':
    case 'strictObject':
    case 'looseObject': {
      const shape = args.trim();
      return plain(shape.startsWith('{') ? await interpretShape(shape, ctx) : { type: 'object' });
    }
    case 'array':
    case 'set': {
      const inner = await interpretExpression(splitTopLevel(args)[0] ?? '', ctx);
      return plain({ type: 'array', items: inner?.schema ?? {} });
    }
    case 'record':
    case 'map': {
      const parts = splitTopLevel(args);
      const value = await interpretExpression(parts[parts.length - 1] ?? '', ctx);
      return plain({ type: 'object', additionalProperties: value?.schema ?? {} });
    }
    case 'tuple': {
      const list = args.trim();
      const first = list.startsWith('[') ? splitTopLevel(list.slice(1, -1))[0] : undefined;
      const inner = first ? await interpretExpression(first, ctx) : null;
      return plain({ type: 'array', items: inner?.schema ?? {} });
    }
    case 'union':
    case 'discriminatedUnion': {
      const parts = splitTopLevel(args);
      const list = parts.find((part) => part.trim().startsWith('['))?.trim() ?? '';
      if (!list.startsWith('[')) return plain({});
      const options = await Promise.all(splitTopLevel(list.slice(1, -1)).map((item) => interpretExpression(item, ctx)));
      const schemas = options.filter((o): o is Interpreted => o !== null).map((o) => o.schema);
      return plain(schemas.length > 0 ? { anyOf: schemas } : {});
    }
    case 'optional': {
      const inner = await interpretExpression(args, ctx);
      return inner ? markOptional(inner) : null;
    }
    case 'nullish': {
      const inner = await interpretExpression(args, ctx);
      return inner ? { schema: { ...inner.schema, nullable: true }, optional: true } : null;
    }
    case 'nullable': {
      const inner = await interpretExpression(args, ctx);
      return inner ? { schema: { ...inner.schema, nullable: true }, optional: inner.optional } : null;
    }
    case 'any':
    case 'unknown':
    case 'lazy':
    case 'custom':
    case 'instanceof':
      return plain({});
    default: {
      const format = STRING_FORMATS[segment.name];
      if (format) return plain({ type: 'string', format });
      return null;
    }
  }
}

async function applyModifier(current: Interpreted, segment: Segment, ctx: Context): Promise<Interpreted> {
  const args = segment.args ?? '';
  const { schema } = current;

  switch (segment.name) {
    case 'optional':
      return markOptional(current);
    case 'nullish':
      return { ...current, schema: { ...schema, nullable: true }, optional: true };
    case 'nullable':
      return { ...current, schema: { ...schema, nullable: true } };
    case 'default':
    case 'catch':
    case 'prefault': {
      const value = parseLiteralValue(args);
      return { schema: value === undefined ? schema : { ...schema, default: value }, optional: true };
    }
    case 'int':
    case 'safe':
      return { ...current, schema: { ...schema, type: 'integer' } };
    case 'array':
      return { ...current, schema: { type: 'array', items: schema } };
    case 'min':
    case 'gte':
    case 'gt':
    case 'max':
    case 'lte':
    case 'lt':
    case 'length':
    case 'nonempty':
    case 'positive':
    case 'nonnegative':
    case 'regex':
      return { ...current, schema: await applyConstraint(schema, segment.name, args, ctx) };
    case 'pipe': {
      // `z.string().transform(...).pipe(z.string().datetime())`: el formato final describe mejor el valor.
      const piped = await interpretExpression(args, ctx);
      const format = piped?.schema.format;
      return format && schema.type === 'string' ? { ...current, schema: { ...schema, format } } : current;
    }
    case 'or': {
      const other = await interpretExpression(args, ctx);
      return other ? { ...current, schema: { anyOf: [schema, other.schema] } } : current;
    }
    case 'extend':
    case 'safeExtend':
    case 'merge':
    case 'and': {
      const trimmed = args.trim();
      const extra = trimmed.startsWith('{')
        ? await interpretShape(trimmed, ctx)
        : (await interpretExpression(trimmed, ctx))?.schema;
      return extra ? { ...current, schema: mergeObjects(schema, extra) } : current;
    }
    case 'partial':
      return { ...current, schema: { ...schema, required: undefined } };
    case 'required':
      return { ...current, schema: { ...schema, required: Object.keys(schema.properties ?? {}) } };
    case 'pick':
    case 'omit': {
      const mask = parseLiteralValue(args);
      if (!mask || typeof mask !== 'object' || !schema.properties) return current;
      const keys = new Set(Object.keys(mask));
      const keep = (key: string) => (segment.name === 'pick' ? keys.has(key) : !keys.has(key));
      const properties = Object.fromEntries(Object.entries(schema.properties).filter(([key]) => keep(key)));
      const required = schema.required?.filter(keep);
      return { ...current, schema: { ...schema, properties, required: required?.length ? required : undefined } };
    }
    default: {
      const format = STRING_FORMATS[segment.name];
      if (format && schema.type === 'string') {
        return { ...current, schema: { ...schema, format } };
      }
      // min, max, length, regex, trim, describe, refine, transform, brand, strict... no cambian la forma.
      return current;
    }
  }
}

/** Resuelve un literal numérico (con `_`) o una constante local/importada usada en `.min(CONST)`/`.max(CONST)`. */
export async function resolveNumericConstant(
  expr: string,
  filePath: string,
  loader: SourceLoader,
  depth = 0,
): Promise<number | null> {
  const trimmed = expr.trim();
  if (!trimmed || depth > MAX_DEPTH) return null;
  if (/^-?\d[\d_]*(?:\.[\d_]+)?$/.test(trimmed)) {
    const value = Number(trimmed.replace(/_/g, ''));
    return Number.isFinite(value) ? value : null;
  }
  if (!/^[\w$]+$/.test(trimmed)) return null;
  const code = await loader.load(filePath);
  if (!code) return null;
  const escaped = trimmed.replace(/\$/g, '\\$');
  const decl = new RegExp(`(?:^|[^\\w$.])(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\s*(?::[^=]+)?=(?!=)\\s*([^;\\n]+)`, 'm').exec(code);
  if (decl) {
    const rhs = decl[1].trim().replace(/\s+as\s+const$/, '');
    if (rhs !== trimmed) return resolveNumericConstant(rhs, filePath, loader, depth + 1);
  }
  const binding = parseImports(code).get(trimmed);
  if (binding && binding.imported !== '*' && binding.imported !== 'default') {
    const target = loader.resolve(filePath, binding.specifier);
    if (target) return resolveNumericConstant(binding.imported, target, loader, depth + 1);
  }
  return null;
}

/** Traduce min/max/length/regex/positive de Zod a las restricciones de JSON Schema según el tipo. */
async function applyConstraint(schema: JsonSchema, name: string, args: string, ctx: Context): Promise<JsonSchema> {
  const first = splitTopLevel(args)[0]?.trim() ?? '';
  const next = { ...schema };

  if (name === 'regex') {
    const literal = /^\/((?:\\.|[^/\\])+)\/[a-z]*$/.exec(first);
    if (literal) next.pattern = literal[1];
    return next;
  }
  const resolved = await resolveNumericConstant(first, ctx.filePath, ctx.loader);
  const value = resolved ?? NaN;
  const numeric = resolved !== null;
  if (schema.type === 'string') {
    if (name === 'nonempty') next.minLength = Math.max(next.minLength ?? 0, 1);
    if (!numeric) return next;
    if (name === 'min' || name === 'gte') next.minLength = value;
    if (name === 'max' || name === 'lte') next.maxLength = value;
    if (name === 'length') { next.minLength = value; next.maxLength = value; }
    return next;
  }
  if (schema.type === 'array') {
    if (name === 'nonempty') next.minItems = 1;
    if (numeric && (name === 'min' || name === 'length')) next.minItems = value;
    return next;
  }
  if (schema.type === 'number' || schema.type === 'integer') {
    if (name === 'positive') next.minimum = Math.max(next.minimum ?? 1, 1);
    if (name === 'nonnegative') next.minimum = Math.max(next.minimum ?? 0, 0);
    if (!numeric) return next;
    if (name === 'min' || name === 'gte') next.minimum = value;
    if (name === 'gt') next.minimum = value + 1;
    if (name === 'max' || name === 'lte') next.maximum = value;
    if (name === 'lt') next.maximum = value - 1;
  }
  return next;
}

function mergeObjects(base: JsonSchema, extra: JsonSchema): JsonSchema {
  const required = [...(base.required ?? []), ...(extra.required ?? [])];
  return {
    ...base,
    type: 'object',
    properties: { ...base.properties, ...extra.properties },
    required: required.length > 0 ? [...new Set(required)] : undefined,
  };
}

async function interpretShape(block: string, ctx: Context): Promise<JsonSchema> {
  const inner = block.trim().replace(/^\{/, '').replace(/\}$/, '');
  let result: JsonSchema = { type: 'object', properties: {}, 'x-validated': true };
  const required: string[] = [];

  for (const prop of splitTopLevel(inner)) {
    if (prop.startsWith('...')) {
      const ref = prop.slice(3).trim().replace(/\.shape$/, '');
      const spread = (await interpretExpression(ref, ctx))?.schema;
      if (spread) result = mergeObjects(result, spread);
      continue;
    }

    const colon = findTopLevelColon(prop);
    const rawKey = colon === -1 ? prop : prop.slice(0, colon);
    const key = parseStringLiteral(rawKey) ?? rawKey.trim();
    const valueText = colon === -1 ? prop : prop.slice(colon + 1);
    if (!/^[\w$-]+$/.test(key)) continue;

    const value = await interpretExpression(valueText, ctx);
    result.properties![key] = value?.schema ?? {};
    if (!value?.optional) required.push(key);
  }

  const allRequired = [...(result.required ?? []), ...required];
  result.required = allRequired.length > 0 ? [...new Set(allRequired)] : undefined;
  return result;
}

function findTopLevelColon(text: string): number {
  const literal = /^\s*(['"`])(?:\\.|(?!\1)[^\\])*\1\s*:/.exec(text);
  if (literal) return literal[0].length - 1;
  return text.search(/:/);
}

const zodImportsCache = new WeakMap<SourceLoader, Map<string, Map<string, string>>>();

/** Si `name` es un import con nombre desde `zod` en el archivo actual, devuelve el nombre original. */
async function zodNamedImport(name: string, ctx: Context): Promise<string | null> {
  let byFile = zodImportsCache.get(ctx.loader);
  if (!byFile) {
    byFile = new Map();
    zodImportsCache.set(ctx.loader, byFile);
  }
  let imports = byFile.get(ctx.filePath);
  if (!imports) {
    imports = new Map();
    const code = await ctx.loader.load(ctx.filePath);
    for (const [local, binding] of parseImports(code ?? '')) {
      if (/^zod(\/v\d|\/mini)?$/.test(binding.specifier) && binding.imported !== 'default' && binding.imported !== '*') {
        imports.set(local, binding.imported);
      }
    }
    byFile.set(ctx.filePath, imports);
  }
  return imports.get(name) ?? null;
}

/** Interpreta una expresión Zod (`z.string().email()`, `userSchema.optional()`, etc.). */
export async function interpretExpression(expression: string, ctx: Context): Promise<Interpreted | null> {
  if (ctx.depth > MAX_DEPTH) return null;
  const segments = parseChain(expression);
  if (!segments) return null;

  let index = 0;
  let current: Interpreted | null = null;
  const next = { ...ctx, depth: ctx.depth + 1 };

  const zodImport = segments[0].args !== null ? await zodNamedImport(segments[0].name, ctx) : null;
  if (zodImport) {
    // `import { object, string } from 'zod'` -> `object({...})`
    current = await interpretBase({ name: zodImport, args: segments[0].args }, next);
    index = 1;
  } else if ((segments[0].name === 'z' || segments[0].name === 'zod') && segments[0].args === null) {
    index = 1;
    while (segments[index] && ['coerce', 'iso', 'string_format'].includes(segments[index].name) && segments[index].args === null) {
      index++;
    }
    if (!segments[index]) return null;
    current = await interpretBase(segments[index], next);
    index++;
  } else if (segments[0].args === null) {
    const schema = await resolveSchemaByName(segments[0].name, ctx.filePath, ctx.loader);
    if (!schema) return null;
    current = { schema, optional: false };
    index = 1;
    // `schema.shape.field`
    if (segments[index]?.name === 'shape' && segments[index + 1]) {
      const field = segments[index + 1].name;
      const fieldSchema = schema.properties?.[field];
      if (!fieldSchema) return null;
      current = { schema: fieldSchema, optional: !schema.required?.includes(field) };
      index += 2;
    }
  }

  if (!current) return null;

  for (; index < segments.length; index++) {
    current = await applyModifier(current, segments[index], next);
  }
  return current;
}

/** Lee una expresión desde `start` hasta el fin de la sentencia (permite cadenas en varias líneas). */
export function readExpression(code: string, start: number): string {
  for (let i = start; i < code.length; i++) {
    const char = code[i];
    if (char === '"' || char === "'" || char === '`') {
      const closing = findStringEnd(code, i);
      i = closing;
      continue;
    }
    if (char === '(' || char === '{' || char === '[') {
      const end = findMatching(code, i);
      if (end === -1) return code.slice(start);
      i = end;
      continue;
    }
    if (char === '<' && /[\w$]\s*$/.test(code.slice(start, i))) {
      const end = findMatchingAngle(code, i);
      if (end !== -1 && code[skipWhitespace(code, end + 1)] === '(') {
        i = end;
        continue;
      }
    }
    if (char === ')' || char === '}' || char === ']' || char === ';' || char === ',') return code.slice(start, i);
    if (char === '\n') {
      const nextChar = code[skipWhitespace(code, i)];
      if (nextChar !== '.' && nextChar !== '?') return code.slice(start, i);
    }
  }
  return code.slice(start);
}

function findStringEnd(code: string, start: number): number {
  const quote = code[start];
  for (let i = start + 1; i < code.length; i++) {
    if (code[i] === '\\') { i++; continue; }
    if (code[i] === quote) return i;
  }
  return code.length - 1;
}

const schemaCache = new WeakMap<SourceLoader, Map<string, Promise<JsonSchema | null>>>();

/**
 * Busca la declaración del schema `name` en `filePath` (o siguiendo sus imports /
 * re-exports) y la traduce a JSON Schema.
 */
export function resolveSchemaByName(name: string, filePath: string, loader: SourceLoader): Promise<JsonSchema | null> {
  let cache = schemaCache.get(loader);
  if (!cache) {
    cache = new Map();
    schemaCache.set(loader, cache);
  }
  const key = `${filePath}#${name}`;
  // Un schema que se referencia a sí mismo (z.lazy, imports circulares) esperaría su propia
  // promesa y nunca se resolvería: mientras está en curso, la referencia recursiva vale null.
  if (inProgress.has(key)) return Promise.resolve(null);
  let cached = cache.get(key);
  if (!cached) {
    inProgress.add(key);
    // Un schema con nombre se resuelve siempre desde profundidad 0: el resultado se cachea y no
    // debe depender del camino (más o menos profundo) por el que se llegó a él la primera vez.
    // Los ciclos los corta `inProgress`.
    cached = resolveUncached(name, filePath, loader).finally(() => inProgress.delete(key));
    cache.set(key, cached);
  }
  return cached;
}

const inProgress = new Set<string>();

async function resolveUncached(name: string, filePath: string, loader: SourceLoader): Promise<JsonSchema | null> {
  if (IGNORED_RECEIVERS.has(name)) return null;
  const code = await loader.load(filePath);
  if (code === null) return null;
  const ctx: Context = { filePath, loader, depth: 0 };

  const escaped = name.replace(/\$/g, '\\$');
  const declaration = name === 'default'
    ? /export\s+default\s+/.exec(code)
    : new RegExp(`(?:^|[^\\w$.])(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\s*(?::[^=]+)?=(?!=)\\s*`, 'm').exec(code);

  if (declaration) {
    const expression = readExpression(code, declaration.index + declaration[0].length);
    return (await interpretExpression(expression, ctx))?.schema ?? null;
  }

  const imports = parseImports(code);
  const binding = imports.get(name);
  if (binding) {
    const target = loader.resolve(filePath, binding.specifier);
    return target ? resolveSchemaByName(binding.imported, target, loader) : null;
  }

  // Re-exports: `export { a as b } from './x'` y `export * from './x'`.
  for (const match of code.matchAll(/export\s+(\{[^}]*\}|\*)\s+from\s+(['"])([^'"]+)\2/g)) {
    const target = loader.resolve(filePath, match[3]);
    if (!target) continue;
    if (match[1] === '*') {
      const found = await resolveSchemaByName(name, target, loader);
      if (found) return found;
      continue;
    }
    for (const part of match[1].slice(1, -1).split(',')) {
      const [imported, local] = part.trim().split(/\s+as\s+/).map((s) => s.trim());
      if ((local ?? imported) === name) return resolveSchemaByName(imported, target, loader);
    }
  }

  return null;
}

export interface InferredBody {
  schema: JsonSchema;
  example: unknown;
}

/**
 * Busca validaciones Zod en el cuerpo de un handler (`schema.parse(x)`, `safeParse`,
 * `parseAsync`, o `z.object({...}).parse(x)`) y devuelve el schema del primer body válido.
 */
export async function inferZodBody(handlerBody: string, filePath: string, loader: SourceLoader): Promise<InferredBody | null> {
  const ctx: Context = { filePath, loader, depth: 0 };

  for (const match of handlerBody.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*(?:safeParse|parse|parseAsync|safeParseAsync)\s*\(/g)) {
    if (IGNORED_RECEIVERS.has(match[1])) continue;
    const schema = await resolveSchemaByName(match[1], filePath, loader);
    if (schema && (schema.type === 'object' || schema.properties)) {
      return { schema, example: exampleFromSchema(schema) };
    }
  }

  // Schema en línea: z.object({...}).parse(body)
  for (const match of handlerBody.matchAll(/\b(?:z|zod)\s*\.\s*object\s*\(/g)) {
    const open = match.index! + match[0].length - 1;
    const close = findMatching(handlerBody, open);
    if (close === -1) continue;
    const after = handlerBody.slice(close + 1);
    if (!/^\s*\.\s*(?:safeParse|parse|parseAsync|safeParseAsync)\s*\(/.test(after)) continue;
    const result = await interpretExpression(handlerBody.slice(match.index, close + 1), ctx);
    if (result) return { schema: result.schema, example: exampleFromSchema(result.schema) };
  }

  return null;
}

/** Interpreta el schema asociado a un identificador (útil para adapters que conocen el nombre del validador). */
export async function inferZodSchemaByName(name: string, filePath: string, loader: SourceLoader): Promise<InferredBody | null> {
  const schema = await resolveSchemaByName(name, filePath, loader);
  return schema ? { schema, example: exampleFromSchema(schema) } : null;
}
