import type { JsonSchema, ResponseMetadata } from '../../types.js';
import { findMatching, objectLiteralProps, parseImports, parseLiteralValue, parseStringLiteral, resolveExportedLocal, splitTopLevel } from './code.js';
import type { SourceLoader } from './source.js';
import { loadPrismaEnums } from './classes.js';
import { interpretExpression, parseChain, readExpression, resolveNumericConstant, type Segment } from './zod.js';

/**
 * Resolución de expresiones de validación a través de archivos y su interpretación con
 * la librería que corresponda: Zod, Joi, Yup, Valibot, TypeBox o un JSON Schema literal.
 */

const MAX_DEPTH = 5;

export interface ResolvedExpression {
  text: string;
  filePath: string;
}

function declarationOf(code: string, name: string): string | null {
  const escaped = name.replace(/\$/g, '\\$');
  const match = new RegExp(`(?:^|[^\\w$.])(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\s*(?::[^=]+)?=(?!=)\\s*`, 'm').exec(code);
  if (!match) return null;
  const start = match.index + match[0].length;
  if (code[start] === '{' || code[start] === '[') {
    const end = findMatching(code, start);
    if (end !== -1) {
      // Permite `{ ... } as const` y cadenas posteriores (`.keys(...)`).
      const rest = readExpression(code, end + 1);
      return code.slice(start, end + 1) + (rest.trim().startsWith('.') ? rest : '');
    }
  }
  return readExpression(code, start).trim().replace(/\s+as\s+const$/, '');
}

/** Valor asignado a `key` en `module.exports = { key: value }` / `exports.key = value`. */
function commonJsExport(code: string, key: string): string | null {
  const direct = new RegExp(`(?:module\\.)?exports\\.${key.replace(/\$/g, '\\$')}\\s*=\\s*`).exec(code);
  if (direct) return readExpression(code, direct.index + direct[0].length).trim();
  const object = /module\.exports\s*=\s*\{/.exec(code);
  if (object) {
    const open = object.index + object[0].length - 1;
    const props = objectLiteralProps(code.slice(open, findMatching(code, open) + 1));
    return props.get(key) ?? null;
  }
  return null;
}

/**
 * Sigue una expresión (`registerSchema`, `authValidation.register`, `Type.Object(...)`) hasta
 * su definición, atravesando imports, `require` y `module.exports`.
 */
export async function resolveExpression(text: string, filePath: string, loader: SourceLoader, depth = 0): Promise<ResolvedExpression | null> {
  const expression = text.trim();
  if (depth > MAX_DEPTH || !expression) return null;
  const code = await loader.load(filePath);
  if (code === null) return null;

  const identifier = /^([\w$]+)$/.exec(expression);
  const member = /^([\w$]+)\s*\.\s*([\w$]+)$/.exec(expression);
  if (!identifier && !member) return { text: expression, filePath };

  const base = identifier ? identifier[1] : member![1];
  const imports = parseImports(code);
  const binding = imports.get(base);

  if (!binding) {
    const local = declarationOf(code, base);
    if (!local) return null;
    if (!member) return resolveExpression(local, filePath, loader, depth + 1);
    // objeto.local: { register: {...} }
    const value = objectLiteralProps(local).get(member[2]);
    return value ? resolveExpression(value, filePath, loader, depth + 1) : null;
  }

  const target = loader.resolve(filePath, binding.specifier);
  const targetCode = target ? await loader.load(target) : null;
  if (!target || !targetCode) return null;

  // El nombre buscado en el módulo de destino.
  let key: string | null;
  if (member && (binding.imported === 'default' || binding.imported === '*')) {
    key = member[2];
  } else if (binding.imported === 'default') {
    key = resolveExportedLocal(targetCode, 'default');
  } else {
    key = binding.imported;
  }
  if (!key) return null;

  const exported = resolveExportedLocal(targetCode, key) ?? key;
  const declared = declarationOf(targetCode, exported) ?? commonJsExport(targetCode, key);
  if (!declared) {
    // Seguir re-exports (`export { a as b } from './x'`, `export * from './x'`).
    for (const match of targetCode.matchAll(/export\s+(\{[^}]*\}|\*)\s+from\s+(['"])([^'"]+)\2/g)) {
      const reTarget = loader.resolve(target, match[3]);
      if (!reTarget) continue;
      if (match[1] === '*') {
        const found = await resolveExpression(key, reTarget, loader, depth + 1);
        if (found) {
          if (!member || binding.imported === 'default' || binding.imported === '*') return found;
          const value = objectLiteralProps(found.text).get(member[2]);
          return value ? resolveExpression(value, found.filePath, loader, depth + 1) : null;
        }
        continue;
      }
      for (const part of match[1].slice(1, -1).split(',')) {
        const [imported, local] = part.trim().split(/\s+as\s+/).map((s) => s.trim());
        if ((local ?? imported) === key) {
          const found = await resolveExpression(imported, reTarget, loader, depth + 1);
          if (!found || !member || binding.imported === 'default' || binding.imported === '*') return found;
          const value = objectLiteralProps(found.text).get(member[2]);
          return value ? resolveExpression(value, found.filePath, loader, depth + 1) : null;
        }
      }
    }
    return null;
  }
  const resolved = await resolveExpression(declared, target, loader, depth + 1);
  if (!resolved || !member || binding.imported === 'default' || binding.imported === '*') return resolved;
  // import { validations } from ...; validations.register
  const value = objectLiteralProps(resolved.text).get(member[2]);
  return value ? resolveExpression(value, resolved.filePath, loader, depth + 1) : null;
}

/** Resuelve una expresión (`[Enum.A, 'b']`, `CONST_ARRAY`, `Object.values(Enum)`) a valores literales. */
export async function resolveLiteralList(
  expr: string,
  filePath: string,
  loader: SourceLoader,
  depth = 0,
): Promise<unknown[] | null> {
  if (depth > MAX_DEPTH) return null;
  const trimmed = expr.trim();
  if (!trimmed) return null;

  const direct = parseLiteralValue(trimmed);
  if (Array.isArray(direct)) return direct;

  const objValues = /^Object\s*\.\s*values\s*\(\s*([\w$]+)\s*\)$/.exec(trimmed);
  if (objValues) {
    const targetName = objValues[1];
    const resolved = await resolveExpression(targetName, filePath, loader, depth + 1);
    if (resolved) {
      const obj = parseLiteralValue(resolved.text);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return Object.values(obj);
    }
    // También intentar `enum TargetName { ... }` en el archivo o su import.
    const code = await loader.load(filePath);
    const enumBody = code ? extractEnumValues(code, targetName, filePath, loader) : null;
    if (enumBody) return enumBody;
    return null;
  }

  if (trimmed.startsWith('[') && findMatching(trimmed, 0) === trimmed.length - 1) {
    const items: unknown[] = [];
    for (const part of splitTopLevel(trimmed.slice(1, -1))) {
      const clean = part.trim();
      if (clean.startsWith('...')) {
        const spread = await resolveLiteralList(clean.slice(3), filePath, loader, depth + 1);
        if (spread) items.push(...spread);
        continue;
      }
      const lit = parseLiteralValue(clean);
      if (lit !== undefined) {
        items.push(lit);
        continue;
      }
      const member = await resolveMemberOrConst(clean, filePath, loader, depth + 1);
      if (member !== undefined) items.push(member);
    }
    return items.length > 0 ? items : null;
  }

  if (/^[\w$.]+$/.test(trimmed)) {
    const resolved = await resolveExpression(trimmed, filePath, loader, depth + 1);
    if (resolved && resolved.text.trim() !== trimmed) {
      return resolveLiteralList(resolved.text, resolved.filePath, loader, depth + 1);
    }
  }
  return null;
}

async function resolveMemberOrConst(
  expr: string,
  filePath: string,
  loader: SourceLoader,
  depth: number,
): Promise<unknown> {
  const lit = parseLiteralValue(expr);
  if (lit !== undefined) return lit;
  const resolved = await resolveExpression(expr, filePath, loader, depth + 1);
  if (resolved) {
    const val = parseLiteralValue(resolved.text);
    if (val !== undefined) return val;
  }
  const member = /^([\w$]+)\s*\.\s*([\w$]+)$/.exec(expr.trim());
  if (member) {
    const code = await loader.load(filePath);
    if (code) {
      const members = await extractEnumMemberMap(code, member[1], filePath, loader);
      if (members && member[2] in members) return members[member[2]];
    }
  }
  return undefined;
}

async function extractEnumMemberMap(
  code: string,
  enumName: string,
  filePath: string,
  loader: SourceLoader,
  depth = 0,
  seen: Set<string> = new Set(),
): Promise<Record<string, string | number> | null> {
  if (depth > MAX_DEPTH) return null;
  const visitKey = `${filePath}#${enumName}`;
  if (seen.has(visitKey)) return null;
  seen.add(visitKey);

  const match = new RegExp(`(?:export\\s+)?(?:const\\s+)?enum\\s+${enumName.replace(/\$/g, '\\$')}\\s*\\{`).exec(code);
  if (match) {
    const open = match.index + match[0].length - 1;
    const close = findMatching(code, open);
    if (close === -1) return null;
    const map: Record<string, string | number> = {};
    let auto = 0;
    for (const part of splitTopLevel(code.slice(open + 1, close))) {
      const [keyRaw, valRaw] = part.split('=').map((s) => s.trim());
      if (!keyRaw) continue;
      if (valRaw !== undefined) {
        const val = parseLiteralValue(valRaw);
        if (typeof val === 'string' || typeof val === 'number') {
          map[keyRaw] = val;
          if (typeof val === 'number') auto = val + 1;
        }
      } else {
        map[keyRaw] = auto++;
      }
    }
    return map;
  }
  const binding = parseImports(code).get(enumName);
  if (!binding) return null;
  const target = loader.resolve(filePath, binding.specifier);
  if (!target) {
    // Enums importados desde `@prisma/client`: resolver desde `prisma/schema.prisma`.
    const prismaEnums = await loadPrismaEnums(loader, filePath);
    const key = binding.imported === 'default' || binding.imported === '*' ? enumName : binding.imported;
    const values = prismaEnums.get(key);
    return values ? Object.fromEntries(values.map((v) => [v, v])) : null;
  }
  const targetCode = await loader.load(target);
  if (!targetCode) return null;
  const key = binding.imported === 'default' || binding.imported === '*' ? enumName : binding.imported;
  return extractEnumMemberMap(targetCode, key, target, loader, depth + 1, seen);
}

async function extractEnumValues(
  code: string,
  enumName: string,
  filePath: string,
  loader: SourceLoader,
): Promise<(string | number)[] | null> {
  const map = await extractEnumMemberMap(code, enumName, filePath, loader);
  return map ? Object.values(map) : null;
}

interface Interpreted {
  schema: JsonSchema;
  required: boolean;
}

interface LibBinding {
  lib: 'yup' | 'valibot';
  /** `'*'` para imports de namespace o default (`import * as v from 'valibot'`), o el nombre exportado. */
  imported: string;
}

const libImportsCache = new WeakMap<SourceLoader, Map<string, Map<string, LibBinding>>>();

async function fileLibImports(filePath: string, loader: SourceLoader): Promise<Map<string, LibBinding>> {
  let byFile = libImportsCache.get(loader);
  if (!byFile) {
    byFile = new Map();
    libImportsCache.set(loader, byFile);
  }
  let cached = byFile.get(filePath);
  if (!cached) {
    cached = new Map();
    const code = await loader.load(filePath);
    for (const [local, binding] of parseImports(code ?? '')) {
      const lib = binding.specifier === 'yup'
        ? 'yup'
        : (binding.specifier === 'valibot' || binding.specifier.startsWith('valibot/')) ? 'valibot' : null;
      if (!lib) continue;
      const imported = binding.imported === 'default' || binding.imported === '*' ? '*' : binding.imported;
      cached.set(local, { lib, imported });
    }
    byFile.set(filePath, cached);
  }
  return cached;
}

function mergeObjectSchemas(base: JsonSchema, extra: JsonSchema): JsonSchema {
  const required = [...(base.required ?? []), ...(extra.required ?? [])];
  return {
    ...base,
    ...extra,
    type: 'object',
    properties: { ...base.properties, ...extra.properties },
    required: required.length > 0 ? [...new Set(required)] : undefined,
    'x-validated': true,
  };
}

function filterObjectKeys(schema: JsonSchema, keysText: string | undefined, mode: 'pick' | 'omit'): JsonSchema {
  const raw = keysText ? parseLiteralValue(keysText) : undefined;
  if (!Array.isArray(raw) || !schema.properties) return schema;
  const keys = new Set(raw.filter((item): item is string => typeof item === 'string'));
  const keep = (key: string) => (mode === 'pick' ? keys.has(key) : !keys.has(key));
  const properties = Object.fromEntries(Object.entries(schema.properties).filter(([key]) => keep(key)));
  const required = schema.required?.filter(keep);
  return { ...schema, properties, required: required?.length ? required : undefined };
}

// ---------------------------------------------------------------------------
// Joi
// ---------------------------------------------------------------------------

async function joiObject(props: string, filePath: string, loader: SourceLoader, depth: number): Promise<JsonSchema> {
  const schema: JsonSchema = { type: 'object', properties: {}, 'x-validated': true };
  const required: string[] = [];
  for (const [key, value] of objectLiteralProps(props)) {
    const inner = await interpretJoi(value, filePath, loader, depth + 1);
    schema.properties![key] = inner?.schema ?? {};
    if (inner?.required) required.push(key);
  }
  if (required.length > 0) schema.required = required;
  return schema;
}

export async function interpretJoi(text: string, filePath: string, loader: SourceLoader, depth = 0): Promise<Interpreted | null> {
  if (depth > MAX_DEPTH) return null;
  const resolved = await resolveExpression(text, filePath, loader);
  if (!resolved) return null;
  const segments = parseChain(resolved.text);
  if (!segments || !/^joi$/i.test(segments[0].name)) return null;
  const file = resolved.filePath;

  let schema: JsonSchema = {};
  let required = false;
  for (const segment of segments.slice(1)) {
    const args = segment.args ?? '';
    const first = splitTopLevel(args)[0]?.trim() ?? '';
    const number = Number(first);
    switch (segment.name) {
      case 'string': schema = { ...schema, type: 'string' }; break;
      case 'number': schema = { ...schema, type: 'number' }; break;
      case 'integer': schema = { ...schema, type: 'integer' }; break;
      case 'boolean': case 'bool': schema = { ...schema, type: 'boolean' }; break;
      case 'date': schema = { ...schema, type: 'string', format: 'date-time' }; break;
      case 'email': schema = { ...schema, type: 'string', format: 'email' }; break;
      case 'uri': schema = { ...schema, type: 'string', format: 'uri' }; break;
      case 'guid': case 'uuid': schema = { ...schema, type: 'string', format: 'uuid' }; break;
      case 'isoDate': schema = { ...schema, type: 'string', format: 'date-time' }; break;
      case 'required': required = true; break;
      case 'optional': required = false; break;
      case 'valid': case 'allow': {
        const values: unknown[] = [];
        for (const item of splitTopLevel(args)) {
          const trimmedItem = item.trim();
          if (trimmedItem.startsWith('...')) {
            const spread = await resolveLiteralList(trimmedItem.slice(3), file, loader, depth + 1);
            if (spread) values.push(...spread);
            continue;
          }
          const lit = parseLiteralValue(trimmedItem);
          if (lit !== undefined) {
            values.push(lit);
            continue;
          }
          const member = await resolveMemberOrConst(trimmedItem, file, loader, depth + 1);
          if (member !== undefined) values.push(member);
        }
        const filtered = values.filter((value) => value !== undefined && value !== null && value !== '');
        if (segment.name === 'valid' && filtered.length > 0) schema = { ...schema, enum: filtered };
        break;
      }
      case 'default': {
        const value = parseLiteralValue(args);
        if (value !== undefined) schema = { ...schema, default: value };
        break;
      }
      case 'min': case 'max': case 'length': {
        const resolvedNum = Number.isFinite(number) && first !== ''
          ? number
          : await resolveNumericConstant(first, file, loader);
        if (resolvedNum !== null && Number.isFinite(resolvedNum)) {
          const isString = schema.type === 'string';
          const isArray = schema.type === 'array';
          if (segment.name !== 'max') schema = { ...schema, ...(isString ? { minLength: resolvedNum } : isArray ? { minItems: resolvedNum } : { minimum: resolvedNum }) };
          // El máximo de un array no limita los ejemplos (se genera un solo elemento).
          if (segment.name !== 'min' && !isArray) schema = { ...schema, ...(isString ? { maxLength: resolvedNum } : { maximum: resolvedNum }) };
        }
        break;
      }
      case 'pattern': case 'regex': {
        const literal = /^\/((?:\\.|[^/\\])+)\/[a-z]*$/.exec(first);
        if (literal) schema = { ...schema, pattern: literal[1] };
        break;
      }
      case 'array': schema = { ...schema, type: 'array', items: {} }; break;
      case 'items': {
        const inner = await interpretJoi(first, file, loader, depth + 1);
        schema = { ...schema, type: 'array', items: inner?.schema ?? {} };
        break;
      }
      case 'object':
        schema = first.startsWith('{') ? await joiObject(first, file, loader, depth) : { type: 'object' };
        break;
      case 'keys':
        if (first.startsWith('{')) {
          const extra = await joiObject(first, file, loader, depth);
          schema = mergeObjectSchemas(schema, extra);
        }
        break;
      default:
        break; // custom, messages, label, trim, lowercase...
    }
  }
  return { schema, required };
}

// ---------------------------------------------------------------------------
// Yup
// ---------------------------------------------------------------------------

async function yupObject(props: string, filePath: string, loader: SourceLoader, depth: number): Promise<JsonSchema> {
  const schema: JsonSchema = { type: 'object', properties: {}, 'x-validated': true };
  const required: string[] = [];
  for (const [key, value] of objectLiteralProps(props)) {
    const inner = await interpretYup(value, filePath, loader, depth + 1);
    schema.properties![key] = inner?.schema ?? {};
    if (inner?.required) required.push(key);
  }
  if (required.length > 0) schema.required = required;
  return schema;
}

export async function interpretYup(text: string, filePath: string, loader: SourceLoader, depth = 0): Promise<Interpreted | null> {
  if (depth > MAX_DEPTH) return null;
  const resolved = await resolveExpression(text, filePath, loader);
  if (!resolved) return null;
  const segments = parseChain(resolved.text);
  if (!segments) return null;
  const file = resolved.filePath;
  const imports = await fileLibImports(file, loader);
  const head = imports.get(segments[0].name);

  let chain: Segment[];
  if (segments[0].args === null && (/^yup$/i.test(segments[0].name) || (head?.lib === 'yup' && head.imported === '*'))) {
    chain = segments.slice(1);
  } else if (segments[0].args !== null && head?.lib === 'yup' && head.imported !== '*') {
    chain = [{ name: head.imported, args: segments[0].args }, ...segments.slice(1)];
  } else {
    return null;
  }
  if (chain.length === 0) return null;

  let schema: JsonSchema = {};
  // Igual que en Joi, los campos de Yup son opcionales salvo que encadenen `.required()` / `.defined()`.
  let required = false;

  for (const segment of chain) {
    const args = segment.args ?? '';
    const first = splitTopLevel(args)[0]?.trim() ?? '';
    const number = Number(first);
    switch (segment.name) {
      case 'string': schema = { ...schema, type: 'string' }; break;
      case 'number': schema = { ...schema, type: 'number' }; break;
      case 'integer': schema = { ...schema, type: 'integer' }; break;
      case 'boolean': case 'bool': schema = { ...schema, type: 'boolean' }; break;
      case 'date': schema = { ...schema, type: 'string', format: 'date-time' }; break;
      case 'mixed': break;
      case 'email': schema = { ...schema, type: 'string', format: 'email' }; break;
      case 'url': schema = { ...schema, type: 'string', format: 'uri' }; break;
      case 'uuid': schema = { ...schema, type: 'string', format: 'uuid' }; break;
      case 'datetime': schema = { ...schema, type: 'string', format: 'date-time' }; break;
      case 'required': case 'defined': required = true; break;
      case 'optional': case 'notRequired': required = false; break;
      case 'nullable': schema = { ...schema, nullable: true }; break;
      case 'default': {
        const value = parseLiteralValue(first);
        if (value !== undefined) {
          schema = { ...schema, default: value };
          required = false;
        }
        break;
      }
      case 'oneOf': case 'equals': {
        const values = parseLiteralValue(first);
        if (Array.isArray(values) && values.length > 0) {
          const inferredType = schema.type ?? (typeof values[0] === 'number' ? 'number' : typeof values[0] === 'boolean' ? 'boolean' : 'string');
          schema = { ...schema, type: inferredType, enum: values };
        }
        break;
      }
      case 'positive':
        schema = { ...schema, minimum: schema.type === 'integer' ? 1 : Math.max(schema.minimum ?? 1, 1) };
        break;
      case 'min': case 'max': case 'length': case 'moreThan': case 'lessThan':
        if (Number.isFinite(number) && first !== '') {
          const isString = schema.type === 'string';
          const isArray = schema.type === 'array';
          if (segment.name === 'moreThan') schema = { ...schema, minimum: number + 1 };
          else if (segment.name === 'lessThan') schema = { ...schema, maximum: number - 1 };
          else {
            if (segment.name !== 'max') schema = { ...schema, ...(isString ? { minLength: number } : isArray ? { minItems: number } : { minimum: number }) };
            if (segment.name !== 'min' && !isArray) schema = { ...schema, ...(isString ? { maxLength: number } : { maximum: number }) };
          }
        }
        break;
      case 'matches': {
        const literal = /^\/((?:\\.|[^/\\])+)\/[a-z]*$/.exec(first);
        if (literal) schema = { ...schema, pattern: literal[1] };
        break;
      }
      case 'array': {
        const inner = first ? await interpretYup(first, file, loader, depth + 1) : null;
        schema = { ...schema, type: 'array', items: inner?.schema ?? {} };
        break;
      }
      case 'of': {
        const inner = first ? await interpretYup(first, file, loader, depth + 1) : null;
        schema = { ...schema, type: 'array', items: inner?.schema ?? {} };
        break;
      }
      case 'object':
        schema = first.startsWith('{') ? await yupObject(first, file, loader, depth) : { type: 'object' };
        break;
      case 'shape':
        if (first.startsWith('{')) {
          const extra = await yupObject(first, file, loader, depth);
          schema = mergeObjectSchemas(schema, extra);
        }
        break;
      case 'concat': {
        const extra = first ? await interpretYup(first, file, loader, depth + 1) : null;
        if (extra?.schema.properties) schema = mergeObjectSchemas(schema, extra.schema);
        break;
      }
      case 'pick':
        schema = filterObjectKeys(schema, first, 'pick');
        break;
      case 'omit':
        schema = filterObjectKeys(schema, first, 'omit');
        break;
      default:
        break;
    }
  }
  return { schema, required };
}

// ---------------------------------------------------------------------------
// Valibot
// ---------------------------------------------------------------------------

const VALIBOT_BUILDERS = new Set([
  'string', 'number', 'bigint', 'boolean', 'date', 'literal', 'picklist', 'enum', 'enum_',
  'array', 'tuple', 'record', 'union', 'variant', 'intersect',
  'object', 'strictObject', 'looseObject', 'objectWithRest',
  'optional', 'exactOptional', 'undefinedable', 'nullable', 'nullish', 'nonOptional', 'nonNullable', 'nonNullish', 'fallback',
  'pipe', 'pipeAsync', 'partial', 'required', 'pick', 'omit', 'any', 'unknown', 'lazy', 'custom', 'instance',
]);

const VALIBOT_FORMATS: Record<string, string> = {
  email: 'email',
  url: 'uri',
  uuid: 'uuid',
  isoDate: 'date',
  isoTime: 'time',
  isoDateTime: 'date-time',
  isoTimestamp: 'date-time',
  ipv4: 'ipv4',
  ipv6: 'ipv6',
  cuid2: 'cuid2',
  ulid: 'ulid',
  nanoid: 'nanoid',
  base64: 'byte',
};

function extractValibotCall(segments: Segment[], imports: Map<string, LibBinding>): { name: string; args: string } | null {
  if (segments.length === 2 && segments[0].args === null && segments[1].args !== null) {
    const head = imports.get(segments[0].name);
    const isValibotNs = (head?.lib === 'valibot' && head.imported === '*')
      || ((segments[0].name === 'v' || segments[0].name === 'valibot') && (VALIBOT_BUILDERS.has(segments[1].name) || segments[1].name in VALIBOT_FORMATS || /^(?:min|max|gt|lt|nonEmpty|length|integer|safeInteger|regex|value)/.test(segments[1].name)));
    if (isValibotNs) return { name: segments[1].name, args: segments[1].args };
  }
  if (segments.length === 1 && segments[0].args !== null) {
    const head = imports.get(segments[0].name);
    if (head?.lib === 'valibot' && head.imported !== '*') {
      return { name: head.imported, args: segments[0].args };
    }
  }
  return null;
}

function applyValibotAction(schema: JsonSchema, actionText: string, imports: Map<string, LibBinding>): JsonSchema {
  const segments = parseChain(actionText);
  if (!segments) return schema;
  const call = extractValibotCall(segments, imports)
    ?? (segments.length === 1 && segments[0].args !== null ? { name: segments[0].name, args: segments[0].args } : null);
  if (!call) return schema;

  const first = splitTopLevel(call.args)[0]?.trim() ?? '';
  const num = Number(first);
  const numeric = Number.isFinite(num) && first !== '';

  if (call.name in VALIBOT_FORMATS && schema.type === 'string') {
    return { ...schema, format: VALIBOT_FORMATS[call.name] };
  }
  switch (call.name) {
    case 'integer': case 'safeInteger':
      return { ...schema, type: 'integer' };
    case 'minLength':
      if (!numeric) return schema;
      return schema.type === 'array' ? { ...schema, minItems: num } : { ...schema, minLength: num };
    case 'maxLength':
      return numeric && schema.type === 'string' ? { ...schema, maxLength: num } : schema;
    case 'length':
      if (!numeric) return schema;
      return schema.type === 'array' ? { ...schema, minItems: num } : { ...schema, minLength: num, maxLength: num };
    case 'nonEmpty':
      return schema.type === 'array'
        ? { ...schema, minItems: Math.max(schema.minItems ?? 0, 1) }
        : { ...schema, minLength: Math.max(schema.minLength ?? 0, 1) };
    case 'minValue':
      return numeric ? { ...schema, minimum: num } : schema;
    case 'maxValue':
      return numeric ? { ...schema, maximum: num } : schema;
    case 'gtValue':
      return numeric ? { ...schema, minimum: num + 1 } : schema;
    case 'ltValue':
      return numeric ? { ...schema, maximum: num - 1 } : schema;
    case 'value': {
      const val = parseLiteralValue(first);
      return val !== undefined ? { ...schema, enum: [val] } : schema;
    }
    case 'regex': {
      const literal = /^\/((?:\\.|[^/\\])+)\/[a-z]*$/.exec(first);
      return literal ? { ...schema, pattern: literal[1] } : schema;
    }
    default:
      return schema;
  }
}

function applyLegacyValibotPipe(schema: JsonSchema, maybeArrayArg: string | undefined, imports: Map<string, LibBinding>): JsonSchema {
  const trimmed = maybeArrayArg?.trim() ?? '';
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return schema;
  let next = schema;
  for (const action of splitTopLevel(trimmed.slice(1, -1))) {
    next = applyValibotAction(next, action, imports);
  }
  return next;
}

async function valibotObject(shapeText: string, filePath: string, loader: SourceLoader, depth: number): Promise<JsonSchema> {
  const trimmed = shapeText.trim();
  if (!trimmed.startsWith('{')) return { type: 'object' };
  let result: JsonSchema = { type: 'object', properties: {}, 'x-validated': true };
  const required: string[] = [];

  for (const prop of splitTopLevel(trimmed.replace(/^\{/, '').replace(/\}$/, ''))) {
    if (prop.startsWith('...')) {
      const ref = prop.slice(3).trim().replace(/\.entries$/, '');
      const spread = await interpretValibot(ref, filePath, loader, depth + 1);
      if (spread?.schema.properties) result = mergeObjectSchemas(result, spread.schema);
      continue;
    }
    const colon = prop.indexOf(':');
    if (colon === -1) continue;
    const rawKey = prop.slice(0, colon);
    const key = parseStringLiteral(rawKey) ?? rawKey.trim();
    const valueText = prop.slice(colon + 1);
    if (!/^[\w$-]+$/.test(key)) continue;

    const inner = await interpretValibot(valueText, filePath, loader, depth + 1);
    result.properties![key] = inner?.schema ?? {};
    if (inner?.required !== false) required.push(key);
  }

  const allRequired = [...(result.required ?? []), ...required];
  result.required = allRequired.length > 0 ? [...new Set(allRequired)] : undefined;
  return result;
}

export async function interpretValibot(text: string, filePath: string, loader: SourceLoader, depth = 0): Promise<Interpreted | null> {
  if (depth > MAX_DEPTH) return null;
  const resolved = await resolveExpression(text, filePath, loader);
  if (!resolved) return null;
  const segments = parseChain(resolved.text);
  if (!segments) return null;
  const file = resolved.filePath;
  const imports = await fileLibImports(file, loader);
  const call = extractValibotCall(segments, imports);
  if (!call) return null;

  const args = splitTopLevel(call.args);

  switch (call.name) {
    case 'string':
      return { schema: applyLegacyValibotPipe({ type: 'string' }, args[0]?.trim().startsWith('[') ? args[0] : args[1], imports), required: true };
    case 'number':
      return { schema: applyLegacyValibotPipe({ type: 'number' }, args[0]?.trim().startsWith('[') ? args[0] : args[1], imports), required: true };
    case 'bigint':
      return { schema: { type: 'integer' }, required: true };
    case 'boolean':
      return { schema: { type: 'boolean' }, required: true };
    case 'date':
      return { schema: { type: 'string', format: 'date-time', 'x-date-object': true }, required: true };
    case 'literal': {
      const value = parseLiteralValue(args[0] ?? '');
      const type = typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'string';
      return { schema: value !== undefined ? { type, enum: [value] } : {}, required: true };
    }
    case 'picklist': {
      const values = parseLiteralValue(args[0] ?? '');
      if (Array.isArray(values) && values.length > 0) {
        return { schema: { type: typeof values[0] === 'number' ? 'number' : 'string', enum: values }, required: true };
      }
      return { schema: { type: 'string' }, required: true };
    }
    case 'enum': case 'enum_':
      return { schema: { type: 'string' }, required: true };
    case 'optional': case 'exactOptional': case 'undefinedable': case 'nullish': {
      const inner = await interpretValibot(args[0] ?? '', file, loader, depth + 1);
      if (!inner) return null;
      const def = args[1] !== undefined ? parseLiteralValue(args[1]) : undefined;
      return {
        schema: {
          ...inner.schema,
          ...(call.name === 'nullish' ? { nullable: true } : {}),
          ...(def !== undefined ? { default: def } : {}),
        },
        required: false,
      };
    }
    case 'nullable': {
      const inner = await interpretValibot(args[0] ?? '', file, loader, depth + 1);
      if (!inner) return null;
      const def = args[1] !== undefined ? parseLiteralValue(args[1]) : undefined;
      return {
        schema: { ...inner.schema, nullable: true, ...(def !== undefined ? { default: def } : {}) },
        required: def === undefined ? inner.required : false,
      };
    }
    case 'nonOptional': case 'nonNullable': case 'nonNullish': {
      const inner = await interpretValibot(args[0] ?? '', file, loader, depth + 1);
      return inner ? { schema: inner.schema, required: true } : null;
    }
    case 'fallback': {
      const inner = await interpretValibot(args[0] ?? '', file, loader, depth + 1);
      if (!inner) return null;
      const def = args[1] !== undefined ? parseLiteralValue(args[1]) : undefined;
      return { schema: def !== undefined ? { ...inner.schema, default: def } : inner.schema, required: def === undefined ? inner.required : false };
    }
    case 'pipe': case 'pipeAsync': {
      const base = await interpretValibot(args[0] ?? '', file, loader, depth + 1);
      if (!base) return null;
      let schema = base.schema;
      for (const action of args.slice(1)) {
        schema = applyValibotAction(schema, action, imports);
      }
      return { schema, required: base.required };
    }
    case 'array': {
      const inner = await interpretValibot(args[0] ?? '', file, loader, depth + 1);
      return { schema: applyLegacyValibotPipe({ type: 'array', items: inner?.schema ?? {} }, args[1], imports), required: true };
    }
    case 'tuple': {
      const list = args[0]?.trim() ?? '';
      const first = list.startsWith('[') ? splitTopLevel(list.slice(1, -1))[0] : undefined;
      const inner = first ? await interpretValibot(first, file, loader, depth + 1) : null;
      return { schema: { type: 'array', items: inner?.schema ?? {} }, required: true };
    }
    case 'record': {
      const inner = await interpretValibot(args[args.length - 1] ?? '', file, loader, depth + 1);
      return { schema: { type: 'object', additionalProperties: inner?.schema ?? {} }, required: true };
    }
    case 'union': case 'variant': {
      const list = args[args.length - 1]?.trim() ?? '';
      const items = list.startsWith('[') ? splitTopLevel(list.slice(1, -1)) : [];
      const schemas = (await Promise.all(items.map((item) => interpretValibot(item, file, loader, depth + 1))))
        .filter((item): item is Interpreted => item !== null)
        .map((item) => item.schema);
      const literals = schemas.length > 0 && schemas.every((s) => s.enum?.length === 1) ? schemas.map((s) => s.enum![0]) : null;
      return { schema: literals ? { type: typeof literals[0] === 'number' ? 'number' : 'string', enum: literals } : (schemas.length > 0 ? { anyOf: schemas } : {}), required: true };
    }
    case 'intersect': {
      const list = args[0]?.trim() ?? '';
      const items = list.startsWith('[') ? splitTopLevel(list.slice(1, -1)) : [];
      let merged: JsonSchema = { type: 'object', properties: {} };
      for (const item of items) {
        const inner = await interpretValibot(item, file, loader, depth + 1);
        if (inner?.schema) merged = mergeObjectSchemas(merged, inner.schema);
      }
      return { schema: merged, required: true };
    }
    case 'object': case 'strictObject': case 'looseObject': case 'objectWithRest':
      return { schema: await valibotObject(args[0] ?? '{}', file, loader, depth), required: true };
    case 'partial': {
      const base = await interpretValibot(args[0] ?? '', file, loader, depth + 1);
      return base ? { schema: { ...base.schema, required: undefined }, required: true } : null;
    }
    case 'required': {
      const base = await interpretValibot(args[0] ?? '', file, loader, depth + 1);
      return base ? { schema: { ...base.schema, required: Object.keys(base.schema.properties ?? {}) }, required: true } : null;
    }
    case 'pick': {
      const base = await interpretValibot(args[0] ?? '', file, loader, depth + 1);
      return base ? { schema: filterObjectKeys(base.schema, args[1], 'pick'), required: true } : null;
    }
    case 'omit': {
      const base = await interpretValibot(args[0] ?? '', file, loader, depth + 1);
      return base ? { schema: filterObjectKeys(base.schema, args[1], 'omit'), required: true } : null;
    }
    default:
      return { schema: {}, required: true };
  }
}

// ---------------------------------------------------------------------------
// TypeBox
// ---------------------------------------------------------------------------

function typeboxOptions(text: string | undefined): JsonSchema {
  if (!text) return {};
  const options = parseLiteralValue(text);
  if (!options || typeof options !== 'object') return {};
  const allowed = ['format', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'default', 'minItems'];
  return Object.fromEntries(Object.entries(options).filter(([key]) => allowed.includes(key))) as JsonSchema;
}

export async function interpretTypeBox(text: string, filePath: string, loader: SourceLoader, depth = 0): Promise<Interpreted | null> {
  if (depth > MAX_DEPTH) return null;
  const resolved = await resolveExpression(text, filePath, loader);
  if (!resolved) return null;
  const segments = parseChain(resolved.text);
  if (!segments || !['Type', 't', 'T'].includes(segments[0].name) || !segments[1]) return null;
  const file = resolved.filePath;
  const call: Segment = segments[1];
  const args = splitTopLevel(call.args ?? '');

  switch (call.name) {
    case 'String': return { schema: { type: 'string', ...typeboxOptions(args[0]) }, required: true };
    case 'Number': return { schema: { type: 'number', ...typeboxOptions(args[0]) }, required: true };
    case 'Integer': return { schema: { type: 'integer', ...typeboxOptions(args[0]) }, required: true };
    case 'Boolean': return { schema: { type: 'boolean' }, required: true };
    case 'Date': return { schema: { type: 'string', format: 'date-time' }, required: true };
    case 'Literal': {
      const value = parseLiteralValue(args[0] ?? '');
      return { schema: { type: typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'string', enum: [value] }, required: true };
    }
    case 'Optional': {
      const inner = await interpretTypeBox(args[0] ?? '', file, loader, depth + 1);
      return inner ? { schema: inner.schema, required: false } : null;
    }
    case 'Array': {
      const inner = await interpretTypeBox(args[0] ?? '', file, loader, depth + 1);
      return { schema: { type: 'array', items: inner?.schema ?? {}, ...typeboxOptions(args[1]) }, required: true };
    }
    case 'Union': {
      const list = args[0]?.trim() ?? '';
      const options = list.startsWith('[') ? splitTopLevel(list.slice(1, -1)) : [];
      const schemas = (await Promise.all(options.map((option) => interpretTypeBox(option, file, loader, depth + 1))))
        .filter((option): option is Interpreted => option !== null).map((option) => option.schema);
      const literals = schemas.every((s) => s.enum?.length === 1) ? schemas.map((s) => s.enum![0]) : null;
      return { schema: literals ? { type: 'string', enum: literals } : { anyOf: schemas }, required: true };
    }
    case 'Object': {
      const schema: JsonSchema = { type: 'object', properties: {}, 'x-validated': true };
      const required: string[] = [];
      for (const [key, value] of objectLiteralProps(args[0] ?? '{}')) {
        const inner = await interpretTypeBox(value, file, loader, depth + 1);
        schema.properties![key] = inner?.schema ?? {};
        if (inner?.required !== false) required.push(key);
      }
      if (required.length > 0) schema.required = required;
      return { schema, required: true };
    }
    case 'Intersect': {
      const list = args[0]?.trim() ?? '';
      const items = list.startsWith('[') ? splitTopLevel(list.slice(1, -1)) : [];
      let merged: JsonSchema = { type: 'object', properties: {}, 'x-validated': true };
      for (const item of items) {
        const inner = await interpretTypeBox(item, file, loader, depth + 1);
        if (inner?.schema) merged = mergeObjectSchemas(merged, inner.schema);
      }
      return { schema: merged, required: true };
    }
    case 'Record': return { schema: { type: 'object' }, required: true };
    default: return { schema: {}, required: true };
  }
}

// ---------------------------------------------------------------------------
// fluent-json-schema
// ---------------------------------------------------------------------------

const FLUENT_FORMATS: Record<string, string> = {
  EMAIL: 'email',
  UUID: 'uuid',
  DATE_TIME: 'date-time',
  DATE: 'date',
  TIME: 'time',
  URI: 'uri',
  URL: 'uri',
  IPV4: 'ipv4',
  IPV6: 'ipv6',
};

function fluentIdentifiers(code: string | null): Set<string> {
  const names = new Set<string>();
  if (!code) return names;
  for (const [local, binding] of parseImports(code)) {
    if (binding.specifier === 'fluent-json-schema') names.add(local);
  }
  return names;
}

export async function interpretFluentSchema(
  text: string,
  filePath: string,
  loader: SourceLoader,
  depth = 0,
): Promise<Interpreted | null> {
  if (depth > MAX_DEPTH) return null;

  // Permite referencias tipo `Article.required()` dentro de `.prop('article', Article.required())`.
  const directSegments = parseChain(text.trim());
  if (directSegments && directSegments.length >= 2 && directSegments[directSegments.length - 1].name === 'required' && !directSegments[directSegments.length - 1].args?.trim()) {
    const baseText = text.trim().replace(/\.\s*required\s*\(\s*\)\s*$/, '');
    const inner = await interpretFluentSchema(baseText, filePath, loader, depth + 1);
    if (inner) return { schema: inner.schema, required: true };
  }

  const resolved = await resolveExpression(text, filePath, loader);
  if (!resolved) return null;
  const segments = parseChain(resolved.text);
  if (!segments || segments.length < 2 || segments[0].args !== null || segments[1].args === null) return null;

  const file = resolved.filePath;
  const fileCode = await loader.load(file);
  if (!fluentIdentifiers(fileCode).has(segments[0].name)) return null;

  const baseCall = segments[1];
  const baseArgs = splitTopLevel(baseCall.args ?? '');
  let schema: JsonSchema;
  let required = false;
  const objRequired: string[] = [];

  switch (baseCall.name) {
    case 'object':
      schema = { type: 'object', properties: {}, 'x-validated': true };
      break;
    case 'string':
      schema = { type: 'string' };
      break;
    case 'number':
      schema = { type: 'number' };
      break;
    case 'integer':
      schema = { type: 'integer' };
      break;
    case 'boolean':
      schema = { type: 'boolean' };
      break;
    case 'array':
      schema = { type: 'array', items: {} };
      break;
    case 'null':
      schema = { nullable: true };
      break;
    case 'enum': {
      const values = parseLiteralValue(baseArgs[0] ?? '');
      schema = Array.isArray(values) && values.length > 0
        ? { type: typeof values[0] === 'number' ? 'number' : typeof values[0] === 'boolean' ? 'boolean' : 'string', enum: values }
        : { type: 'string' };
      break;
    }
    default:
      return null;
  }

  for (const segment of segments.slice(2)) {
    if (segment.args === null) continue;
    const segArgs = splitTopLevel(segment.args);
    const first = segArgs[0]?.trim() ?? '';

    switch (segment.name) {
      case 'prop': {
        const key = parseStringLiteral(first);
        const valueExpr = segArgs[1]?.trim();
        if (!key || !valueExpr) break;
        const inner = await interpretFluentSchema(valueExpr, file, loader, depth + 1);
        schema.properties ??= {};
        schema.properties[key] = inner?.schema ?? {};
        if (inner?.required) objRequired.push(key);
        break;
      }
      case 'items': {
        const inner = first ? await interpretFluentSchema(first, file, loader, depth + 1) : null;
        if (inner) schema = { ...schema, type: 'array', items: inner.schema };
        break;
      }
      case 'required': {
        if (!first) {
          required = true;
        } else {
          const list = parseLiteralValue(first);
          if (Array.isArray(list)) {
            for (const item of list) if (typeof item === 'string') objRequired.push(item);
          }
        }
        break;
      }
      case 'enum': {
        const values = parseLiteralValue(first);
        if (Array.isArray(values)) schema = { ...schema, enum: values };
        break;
      }
      case 'default': {
        const value = parseLiteralValue(first);
        if (value !== undefined) schema = { ...schema, default: value };
        break;
      }
      case 'format': {
        const directFmt = parseStringLiteral(first);
        const upperMatch = /\b(EMAIL|UUID|DATE_TIME|DATE|TIME|URI|URL|IPV4|IPV6)\b/i.exec(first);
        const fmt = directFmt ?? (upperMatch ? FLUENT_FORMATS[upperMatch[1].toUpperCase()] : null);
        if (fmt) schema = { ...schema, format: fmt };
        break;
      }
      case 'minLength': case 'maxLength': case 'minimum': case 'maximum': case 'minItems': case 'maxItems': {
        const n = parseLiteralValue(first);
        if (typeof n === 'number') schema = { ...schema, [segment.name]: n };
        break;
      }
      case 'pattern': {
        const regexLit = /^\/((?:\\.|[^/\\])+)\/[a-z]*$/.exec(first);
        const strLit = parseStringLiteral(first);
        if (regexLit) schema = { ...schema, pattern: regexLit[1] };
        else if (strLit) schema = { ...schema, pattern: strLit };
        break;
      }
      default:
        break;
    }
  }

  if (schema.type === 'object' && objRequired.length > 0) {
    schema.required = [...new Set([...(schema.required ?? []), ...objRequired])];
  }
  return { schema, required };
}

// ---------------------------------------------------------------------------
// Despacho
// ---------------------------------------------------------------------------

/**
 * Interpreta una expresión de validación con la librería que corresponda
 * (Joi, Yup, Valibot, TypeBox, fluent-json-schema, Zod o un JSON Schema literal).
 */
export async function interpretSchema(text: string, filePath: string, loader: SourceLoader): Promise<JsonSchema | null> {
  const resolved = await resolveExpression(text, filePath, loader);
  if (!resolved) return null;
  const expression = resolved.text.trim();
  if (/^joi\s*\./i.test(expression)) return (await interpretJoi(expression, resolved.filePath, loader))?.schema ?? null;
  const yup = await interpretYup(expression, resolved.filePath, loader);
  if (yup) return yup.schema;
  const valibot = await interpretValibot(expression, resolved.filePath, loader);
  if (valibot) return valibot.schema;
  if (/^(?:Type|t|T)\s*\.\s*[A-Z]/.test(expression)) return (await interpretTypeBox(expression, resolved.filePath, loader))?.schema ?? null;
  const fluent = await interpretFluentSchema(expression, resolved.filePath, loader);
  if (fluent) return fluent.schema;
  if (expression.startsWith('{')) {
    const literal = parseLiteralValue(expression);
    return literal && typeof literal === 'object' ? (literal as JsonSchema) : null;
  }
  const zod = await interpretExpression(expression, { filePath: resolved.filePath, loader, depth: 0 });
  return zod?.schema ?? null;
}

export interface ValidatorObject {
  body?: JsonSchema;
  /** Schema de la query (propiedades y obligatorios). */
  query?: JsonSchema;
  headers?: string[];
  responses?: Record<number, ResponseMetadata>;
}

function parseResponseStatusKey(key: string): number | null {
  if (/^\d{3}$/.test(key)) return Number(key);
  if (/^[245]xx$/i.test(key)) return Number(key[0]) * 100;
  return null;
}

/**
 * Objeto validador `{ body, query, params, response }` (celebrate, validate(schema) de boilerplates,
 * schema de ruta de Fastify): devuelve los schemas de entrada y de respuesta por código HTTP.
 */
export async function interpretValidatorObject(text: string, filePath: string, loader: SourceLoader): Promise<ValidatorObject | null> {
  const resolved = await resolveExpression(text, filePath, loader);
  if (!resolved || !resolved.text.trim().startsWith('{')) return null;
  const props = objectLiteralProps(resolved.text.trim());
  const pick = (...keys: string[]) => keys.map((key) => props.get(key) ?? props.get(`[Segments.${key.toUpperCase()}]`)).find(Boolean);
  const bodyText = pick('body');
  const queryText = pick('query', 'querystring');
  const headersText = pick('headers');
  const responseText = pick('response', 'responses');
  if (!bodyText && !queryText && !headersText && !responseText) return null;

  const result: ValidatorObject = {};
  if (bodyText) result.body = (await interpretSchema(bodyText, resolved.filePath, loader)) ?? undefined;
  if (queryText) {
    const schema = await interpretSchema(queryText, resolved.filePath, loader);
    if (schema?.properties) result.query = schema;
  }
  if (headersText) result.headers = Object.keys((await interpretSchema(headersText, resolved.filePath, loader))?.properties ?? {});
  if (responseText) {
    const resolvedResp = await resolveExpression(responseText, resolved.filePath, loader);
    if (resolvedResp?.text.trim().startsWith('{')) {
      const responses: Record<number, ResponseMetadata> = {};
      for (const [statusKey, schemaExpr] of objectLiteralProps(resolvedResp.text.trim())) {
        const code = parseResponseStatusKey(statusKey);
        if (code === null) continue;
        if (code === 204) {
          responses[204] = {};
          continue;
        }
        const schema = await interpretSchema(schemaExpr, resolvedResp.filePath, loader);
        if (schema && (schema.type || schema.properties || schema.enum || schema.anyOf)) {
          responses[code] = { schema };
        }
      }
      if (Object.keys(responses).length > 0) result.responses = responses;
    }
  }
  return result;
}
