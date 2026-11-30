import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import fg from 'fast-glob';
import type { JsonSchema } from '../../types.js';
import { findFunction, findMatching, findTopLevelChar, objectLiteralProps, parseImports, parseLiteralValue, parseStringLiteral, resolveExportedLocal, skipWhitespace, splitTopLevel } from './code.js';
import type { SourceLoader } from './source.js';
import { interpretSchema, resolveLiteralList } from './schemas.js';
import { resolveNumericConstant, resolveSchemaByName } from './zod.js';

/**
 * Lectura estática de clases TypeScript con decoradores (controladores de NestJS y DTOs
 * de class-validator). No usa el compilador de TypeScript: recorre los miembros del cuerpo
 * de la clase respetando llaves, paréntesis y strings.
 */

export interface Decorator {
  name: string;
  args: string;
}

export interface ClassMember {
  kind: 'property' | 'method';
  name: string;
  decorators: Decorator[];
  optional: boolean;
  /** Tipo declarado (propiedades). */
  type?: string;
  /** Lista de parámetros sin paréntesis (métodos). */
  params?: string;
  /** Anotación explícita de tipo de retorno (métodos). */
  returnType?: string;
  /** Cuerpo con llaves (métodos). */
  body?: string;
}

export interface ClassDeclaration {
  name: string;
  /** Texto entre el nombre y la llave de apertura (`extends X implements Y`). */
  heritage: string;
  /** Decoradores de la clase. */
  decorators: Decorator[];
  body: string;
  start: number;
}

const MODIFIERS = new Set(['public', 'private', 'protected', 'readonly', 'static', 'async', 'override', 'declare', 'abstract', 'accessor']);

/** Lee decoradores consecutivos desde `index`. */
export function readDecorators(code: string, index: number): { decorators: Decorator[]; end: number } {
  const decorators: Decorator[] = [];
  let i = skipWhitespace(code, index);
  while (code[i] === '@') {
    const name = /^@([\w$.]+)/.exec(code.slice(i));
    if (!name) break;
    i += name[0].length;
    let args = '';
    const next = skipWhitespace(code, i);
    if (code[next] === '(') {
      const close = findMatching(code, next);
      if (close === -1) break;
      args = code.slice(next + 1, close);
      i = close + 1;
    }
    decorators.push({ name: name[1].split('.').pop()!, args });
    i = skipWhitespace(code, i);
  }
  return { decorators, end: i };
}

/** Avanza hasta el final de una declaración (`;` o salto de línea en el nivel superior). */
function skipStatement(code: string, index: number): number {
  let angle = 0;
  for (let i = index; i < code.length; i++) {
    const char = code[i];
    if (char === '(' || char === '{' || char === '[') {
      const close = findMatching(code, i);
      if (close === -1) return code.length;
      i = close;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      const quote = char;
      for (i++; i < code.length && code[i] !== quote; i++) if (code[i] === '\\') i++;
      continue;
    }
    if (char === '<') angle++;
    else if (char === '>' && code[i - 1] !== '=') angle = Math.max(0, angle - 1);
    else if (char === ';' || char === '}') return i;
    else if (char === '\n' && angle === 0) {
      // Continúa si la siguiente línea sigue la expresión (`|`, `&`, `.`, `?`, `:`).
      const next = code[skipWhitespace(code, i)];
      if (next && '|&.?:=>'.includes(next)) continue;
      return i;
    }
  }
  return code.length;
}

/** Recorre los miembros de un cuerpo de clase (incluyendo llaves). */
export function scanClassMembers(classBody: string): ClassMember[] {
  const code = classBody.trim().replace(/^\{/, '').replace(/\}$/, '');
  const members: ClassMember[] = [];
  let i = 0;

  while (i < code.length) {
    const { decorators, end } = readDecorators(code, i);
    i = end;
    if (i >= code.length) break;
    if (code[i] === ';' || code[i] === ',') { i++; continue; }
    if (code[i] === '[' || code[i] === '#') { i = skipStatement(code, i) + 1; continue; }

    // Modificadores y accessors
    let name: string | null = null;
    while (i < code.length) {
      const word = /^[\w$]+/.exec(code.slice(i));
      if (!word) break;
      const after = skipWhitespace(code, i + word[0].length);
      const isModifier = (MODIFIERS.has(word[0]) || word[0] === 'get' || word[0] === 'set') && /[\w$#[]/.test(code[after] ?? '');
      if (isModifier) { i = after; continue; }
      name = word[0];
      i = after;
      break;
    }
    if (!name) { i++; continue; }

    let optional = false;
    if (code[i] === '?' || code[i] === '!') { optional = code[i] === '?'; i = skipWhitespace(code, i + 1); }
    if (code[i] === '<') {
      const close = code.indexOf('>', i);
      i = close === -1 ? i + 1 : skipWhitespace(code, close + 1);
    }

    if (code[i] === '(') {
      const close = findMatching(code, i);
      if (close === -1) break;
      const params = code.slice(i + 1, close);
      let j = skipWhitespace(code, close + 1);
      let returnType: string | undefined;
      if (code[j] === ':') {
        // Tipo de retorno: avanzar hasta la llave del cuerpo en el nivel superior.
        const typeStart = j + 1;
        let angle = 0;
        for (j++; j < code.length; j++) {
          const char = code[j];
          if (char === '<') angle++;
          else if (char === '>' && code[j - 1] !== '=') angle--;
          else if ((char === '(' || char === '[') || (char === '{' && angle > 0)) j = findMatching(code, j);
          else if ((char === '{' && angle === 0) || char === ';') break;
        }
        returnType = code.slice(typeStart, j).trim() || undefined;
      }
      let body: string | undefined;
      if (code[j] === '{') {
        const bodyEnd = findMatching(code, j);
        body = code.slice(j, bodyEnd + 1);
        j = bodyEnd + 1;
      } else {
        j = skipStatement(code, j) + 1;
      }
      members.push({ kind: 'method', name, decorators, optional, params, returnType, body });
      i = j;
      continue;
    }

    let type: string | undefined;
    if (code[i] === ':') {
      const start = i + 1;
      let j = start;
      let angle = 0;
      for (; j < code.length; j++) {
        const char = code[j];
        if (char === '(' || char === '{' || char === '[') { j = findMatching(code, j); if (j === -1) { j = code.length; break; } continue; }
        if (char === '<') angle++;
        else if (char === '>' && code[j - 1] !== '=') angle--;
        else if (angle === 0 && (char === ';' || char === '=' || char === '}')) break;
        else if (angle === 0 && char === '\n') {
          const next = code[skipWhitespace(code, j)];
          if (!next || !'|&'.includes(next)) break;
        }
      }
      type = code.slice(start, j).trim();
      i = j;
    }
    if (code[i] === '=') i = skipStatement(code, i + 1);
    members.push({ kind: 'property', name, decorators, optional, type });
    if (code[i] === ';' || code[i] === '\n') i++;
  }

  return members;
}

/** Busca una clase por nombre en `code` junto con sus decoradores. */
export function findClass(code: string, name?: string): ClassDeclaration | null {
  const pattern = name
    ? new RegExp(`(?:^|[^\\w$.])class\\s+(${name.replace(/\$/g, '\\$')})\\b([^{]*)\\{`, 'm')
    : /(?:^|[^\w$.])class\s+([\w$]+)\b([^{]*)\{/m;
  const match = pattern.exec(code);
  if (!match) return null;
  const open = match.index + match[0].length - 1;
  const close = findMatching(code, open);
  if (close === -1) return null;
  return {
    name: match[1],
    heritage: match[2].trim(),
    decorators: decoratorsBefore(code, match.index),
    body: code.slice(open, close + 1),
    start: match.index,
  };
}

/** Todas las clases del archivo que tienen el decorador `decoratorName`. */
export function findDecoratedClasses(code: string, decoratorName: string): ClassDeclaration[] {
  const classes: ClassDeclaration[] = [];
  const pattern = /(?:^|[^\w$.])class\s+([\w$]+)\b([^{]*)\{/gm;
  for (const match of code.matchAll(pattern)) {
    const decorators = decoratorsBefore(code, match.index!);
    if (!decorators.some((decorator) => decorator.name === decoratorName)) continue;
    const open = match.index! + match[0].length - 1;
    const close = findMatching(code, open);
    if (close === -1) continue;
    classes.push({ name: match[1], heritage: match[2].trim(), decorators, body: code.slice(open, close + 1), start: match.index! });
  }
  return classes;
}

/** Decoradores escritos justo antes de `index` (saltando `export`, `default`, `abstract`). */
function decoratorsBefore(code: string, index: number): Decorator[] {
  // Retrocede hasta el final de la sentencia anterior en el nivel superior.
  let start = index;
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    const char = code[i];
    // Las llaves de los argumentos de un decorador siempre están dentro de paréntesis.
    if (depth === 0 && (char === ';' || char === '}' || char === '{')) break;
    if (char === ')' || char === ']' || char === '}') depth++;
    else if (char === '(' || char === '[' || char === '{') depth--;
    if (depth < 0) break;
    start = i;
  }
  const region = code.slice(start, index);
  const at = region.indexOf('@');
  if (at === -1) return [];
  return readDecorators(region, at).decorators;
}

export function firstStringArg(args: string): string | null {
  const first = splitTopLevel(args)[0];
  return first === undefined ? null : parseStringLiteral(first);
}

// ---------------------------------------------------------------------------
// DTOs -> JSON Schema
// ---------------------------------------------------------------------------

const MAX_DEPTH = 5;

const VALIDATOR_FORMATS: Record<string, JsonSchema> = {
  IsString: { type: 'string' },
  IsEmail: { type: 'string', format: 'email' },
  IsUUID: { type: 'string', format: 'uuid' },
  IsUrl: { type: 'string', format: 'uri' },
  IsDateString: { type: 'string', format: 'date-time' },
  IsISO8601: { type: 'string', format: 'date-time' },
  IsDate: { type: 'string', format: 'date-time' },
  IsInt: { type: 'integer' },
  IsNumber: { type: 'number' },
  IsNumberString: { type: 'string' },
  IsBoolean: { type: 'boolean' },
  IsPhoneNumber: { type: 'string' },
  IsJWT: { type: 'string', format: 'jwt' },
  IsHexadecimal: { type: 'string', pattern: '^[0-9a-fA-F]+$' },
};

const prismaEnumCache = new WeakMap<SourceLoader, Map<string, Promise<Map<string, string[]>>>>();

function parsePrismaEnums(schemaText: string): Map<string, string[]> {
  const enums = new Map<string, string[]>();
  for (const match of schemaText.matchAll(/^\s*enum\s+([\w$]+)\s*\{([^}]*)\}/gm)) {
    const values: string[] = [];
    for (const rawLine of match[2].split('\n')) {
      const clean = rawLine.replace(/\/\/.*$/, '').trim();
      if (!clean || clean.startsWith('@@')) continue;
      const ident = /^([A-Za-z_][\w$]*)/.exec(clean);
      if (ident) values.push(ident[1]);
    }
    if (values.length > 0) enums.set(match[1], values);
  }
  return enums;
}

export async function loadPrismaEnums(loader: SourceLoader, fromFile: string): Promise<Map<string, string[]>> {
  let byLoader = prismaEnumCache.get(loader);
  if (!byLoader) {
    byLoader = new Map();
    prismaEnumCache.set(loader, byLoader);
  }
  const cacheKey = path.dirname(path.resolve(fromFile));
  let cached = byLoader.get(cacheKey);
  if (!cached) {
    cached = (async () => {
      const merged = new Map<string, string[]>();
      const root = path.resolve(loader.cwd);
      const candidates: string[] = [];
      let dir = path.resolve(fromFile);
      dir = path.dirname(dir);
      while (true) {
        const direct = path.join(dir, 'prisma', 'schema.prisma');
        if (existsSync(direct)) candidates.push(direct);
        if (dir === root) break;
        const parent = path.dirname(dir);
        if (parent === dir || !parent.startsWith(root)) break;
        dir = parent;
      }
      if (candidates.length === 0) {
        const found = await fg(['**/prisma/schema.prisma', '**/*.prisma'], {
          cwd: root,
          ignore: ['**/node_modules/**', '**/dist/**', '**/build/**'],
        });
        for (const rel of found) candidates.push(path.join(root, rel));
      }
      for (const file of candidates) {
        try {
          const content = await readFile(file, 'utf-8');
          for (const [name, values] of parsePrismaEnums(content)) {
            if (!merged.has(name)) merged.set(name, values);
          }
        } catch {
          // ignorar schemas ilegibles
        }
      }
      return merged;
    })();
    byLoader.set(cacheKey, cached);
  }
  return cached;
}

const KNOWN_DECORATORS = new Set([
  ...Object.keys(VALIDATOR_FORMATS),
  'Controller', 'Get', 'Post', 'Put', 'Patch', 'Delete', 'Head', 'Options', 'All',
  'UseGuards', 'UsePipes', 'UseInterceptors', 'UseFilters', 'HttpCode', 'Version', 'Header',
  'Body', 'Query', 'Param', 'Headers', 'UploadedFile', 'UploadedFiles', 'Req', 'Request', 'Res', 'Response',
  'Public', 'SkipAuth', 'AllowAnonymous', 'IsPublic', 'NoAuth',
  'ApiTags', 'ApiBearerAuth', 'ApiProperty', 'ApiPropertyOptional', 'ApiResponse',
  'ApiOkResponse', 'ApiCreatedResponse', 'ApiAcceptedResponse', 'ApiNoContentResponse',
  'ApiBadRequestResponse', 'ApiUnauthorizedResponse', 'ApiForbiddenResponse', 'ApiNotFoundResponse',
  'ApiConflictResponse', 'ApiUnprocessableEntityResponse', 'ApiInternalServerErrorResponse',
  'IsOptional', 'IsNotEmpty', 'IsArray', 'IsIn', 'IsEnum', 'Type', 'Min', 'Max', 'IsPositive',
  'MinLength', 'MaxLength', 'Length', 'ArrayMinSize', 'ArrayMaxSize', 'Matches', 'Equals',
  'Transform', 'Expose', 'Exclude', 'ValidateNested',
]);

async function resolveDecoratorFactory(
  name: string,
  filePath: string,
  loader: SourceLoader,
  depth = 0,
): Promise<{ params: string[]; body: string; filePath: string } | null> {
  if (depth > 3) return null;
  const code = await loader.load(filePath);
  if (!code) return null;
  const localFn = findFunction(code, name);
  if (localFn) {
    return {
      params: localFn.params.map((p) => p.name ?? '').filter(Boolean),
      body: localFn.body,
      filePath,
    };
  }
  const binding = parseImports(code).get(name);
  if (!binding) return null;
  const target = loader.resolve(filePath, binding.specifier);
  if (!target) return null;
  const targetCode = await loader.load(target);
  if (!targetCode) return null;
  const exported = binding.imported === 'default'
    ? resolveExportedLocal(targetCode, 'default') ?? name
    : resolveExportedLocal(targetCode, binding.imported) ?? binding.imported;
  const targetFn = findFunction(targetCode, exported);
  if (targetFn) {
    return {
      params: targetFn.params.map((p) => p.name ?? '').filter(Boolean),
      body: targetFn.body,
      filePath: target,
    };
  }
  const re = await followReExports(exported, target, loader, 0);
  if (re) {
    const reFn = findFunction(re.code, re.name);
    if (reFn) {
      return {
        params: reFn.params.map((p) => p.name ?? '').filter(Boolean),
        body: reFn.body,
        filePath: re.filePath,
      };
    }
  }
  return null;
}

/** Expande decoradores compuestos que llaman a `applyDecorators(...)` (DTOs, controladores y métodos). */
export async function expandDecorators(
  decorators: Decorator[],
  filePath: string,
  loader: SourceLoader,
  depth = 0,
): Promise<Decorator[]> {
  if (depth > 3) return decorators;
  const out: Decorator[] = [];
  for (const decorator of decorators) {
    if (KNOWN_DECORATORS.has(decorator.name)) {
      out.push(decorator);
      continue;
    }
    const factory = await resolveDecoratorFactory(decorator.name, filePath, loader);
    if (!factory || !/\bapplyDecorators\s*\(/.test(factory.body)) {
      out.push(decorator);
      continue;
    }
    let body = factory.body;
    const callArgs = splitTopLevel(decorator.args);
    factory.params.forEach((paramName, idx) => {
      const argVal = callArgs[idx]?.trim();
      if (argVal && (/^['"`]/.test(argVal) || /^-?\d/.test(argVal) || /^[\w$.]+$/.test(argVal))) {
        body = body.replace(new RegExp(`\\b${paramName.replace(/\$/g, '\\$')}\\b`, 'g'), () => argVal);
      }
    });
    const match = /\bapplyDecorators\s*\(/.exec(body);
    if (!match) {
      out.push(decorator);
      continue;
    }
    const open = match.index + match[0].length - 1;
    const close = findMatching(body, open);
    if (close === -1) {
      out.push(decorator);
      continue;
    }
    const inner: Decorator[] = [];
    for (const item of splitTopLevel(body.slice(open + 1, close))) {
      const parsed = /^@?([\w$.]+)\s*(?:\(([\s\S]*)\))?$/.exec(item.trim());
      if (!parsed) continue;
      inner.push({ name: parsed[1].split('.').pop()!, args: parsed[2] ?? '' });
    }
    if (inner.length === 0) {
      out.push(decorator);
      continue;
    }
    out.push(...(await expandDecorators(inner, factory.filePath, loader, depth + 1)));
  }
  return out;
}

interface TypeContext {
  filePath: string;
  loader: SourceLoader;
  depth: number;
  typeArgs?: Map<string, { type: string; ctx: TypeContext }>;
}

async function locate(name: string, ctx: TypeContext): Promise<{ code: string; filePath: string; name: string } | null> {
  const code = await ctx.loader.load(ctx.filePath);
  if (code === null) return null;
  const escaped = name.replace(/\$/g, '\\$');
  if (new RegExp(`(?:class|enum|type|interface)\\s+${escaped}\\b`).test(code)) return { code, filePath: ctx.filePath, name };

  const binding = parseImports(code).get(name);
  if (!binding) return null;
  const target = ctx.loader.resolve(ctx.filePath, binding.specifier);
  const targetCode = target ? await ctx.loader.load(target) : null;
  if (!target || !targetCode) return null;
  const local = binding.imported === 'default' ? resolveExportedLocal(targetCode, 'default') ?? name : binding.imported;
  return (await followReExports(local, target, ctx.loader, 0)) ?? { code: targetCode, filePath: target, name: local };
}

/** Sigue `export * from './x'` y `export { A as B } from './x'` hasta la declaración del tipo. */
async function followReExports(name: string, filePath: string, loader: SourceLoader, depth: number): Promise<{ code: string; filePath: string; name: string } | null> {
  const code = await loader.load(filePath);
  if (code === null || depth > 4) return null;
  const escaped = name.replace(/\$/g, '\\$');
  if (new RegExp(`(?:class|enum|type|interface)\\s+${escaped}\\b`).test(code)) return { code, filePath, name };
  for (const match of code.matchAll(/export\s+(?:type\s+)?(\*|\{[^}]*\})\s+from\s+(['"])([^'"]+)\2/g)) {
    let target = name;
    if (match[1] !== '*') {
      const entry = match[1].slice(1, -1).split(',').map((part) => part.trim().replace(/^type\s+/, '').split(/\s+as\s+/))
        .find(([imported, exported]) => (exported ?? imported) === name);
      if (!entry) continue;
      target = entry[0];
    }
    const next = loader.resolve(filePath, match[3]);
    const found = next ? await followReExports(target, next, loader, depth + 1) : null;
    if (found) return found;
  }
  return null;
}

function withoutRequired(schema: JsonSchema): JsonSchema {
  return { ...schema, required: undefined };
}

function listLiteral(text: string | undefined): string[] {
  const value = text ? parseLiteralValue(text.replace(/\s+as\s+const\s*$/, '')) : undefined;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function mergeObjects(a: JsonSchema, b: JsonSchema): JsonSchema {
  const required = [...(a.required ?? []), ...(b.required ?? [])];
  return {
    type: 'object',
    properties: { ...a.properties, ...b.properties },
    required: required.length > 0 ? [...new Set(required)] : undefined,
    ...(a['x-validated'] || b['x-validated'] ? { 'x-validated': true } : {}),
  };
}

/** Schema de la clase base declarada en `extends ...` (incluye los mapped types de @nestjs/swagger y createZodDto). */
async function heritageSchema(heritage: string, ctx: TypeContext): Promise<JsonSchema | null> {
  const extendsMatch = /extends\s+([\s\S]+?)(?:\s+implements\b|$)/.exec(heritage);
  if (!extendsMatch) return null;
  const expression = extendsMatch[1].trim();
  const call = /^([\w$]+)\s*\(([\s\S]*)\)$/.exec(expression);
  if (!call) return resolveTypeSchema(expression.replace(/<[\s\S]*>$/, ''), { ...ctx, depth: ctx.depth + 1 });

  const [, helper, rawArgs] = call;
  const args = splitTopLevel(rawArgs);
  const next = { ...ctx, depth: ctx.depth + 1 };

  if (helper === 'createZodDto') {
    return resolveSchemaByName(args[0]?.trim() ?? '', ctx.filePath, ctx.loader);
  }
  const base = args[0] ? await resolveTypeSchema(args[0].trim(), next) : null;
  if (!base) return null;

  switch (helper) {
    case 'PartialType':
      return withoutRequired(base);
    case 'PickType':
    case 'OmitType': {
      const keys = new Set(listLiteral(args[1]));
      const keep = (key: string) => (helper === 'PickType' ? keys.has(key) : !keys.has(key));
      const properties = Object.fromEntries(Object.entries(base.properties ?? {}).filter(([key]) => keep(key)));
      const required = base.required?.filter(keep);
      return { type: 'object', properties, required: required?.length ? required : undefined };
    }
    case 'IntersectionType': {
      let merged = base;
      for (const arg of args.slice(1)) {
        const other = await resolveTypeSchema(arg.trim(), next);
        if (other) merged = mergeObjects(merged, other);
      }
      return merged;
    }
    default:
      return base;
  }
}

function hasEachOption(args: string[]): boolean {
  for (const arg of args) {
    const trimmed = arg.trim();
    if (!trimmed.startsWith('{')) continue;
    if (objectLiteralProps(trimmed).get('each')?.trim() === 'true') return true;
  }
  return false;
}

function applyItemOrSelf(schema: JsonSchema, each: boolean, patch: Partial<JsonSchema>): JsonSchema {
  if (!each) return { ...schema, ...patch };
  const items: JsonSchema = { ...(schema.items ?? {}), ...patch };
  return { ...schema, type: 'array', items };
}

async function propertySchema(member: ClassMember, ctx: TypeContext): Promise<{ schema: JsonSchema; optional: boolean }> {
  const decorators = await expandDecorators(member.decorators, ctx.filePath, ctx.loader);
  const names = new Set(decorators.map((decorator) => decorator.name));
  let optional = member.optional || names.has('IsOptional') || names.has('ApiPropertyOptional');
  let schema: JsonSchema = {};

  const typeDecorator = decorators.find((decorator) => decorator.name === 'Type');
  const nestedClass = typeDecorator ? /=>\s*([\w$]+)/.exec(typeDecorator.args)?.[1] : undefined;

  if (member.type) {
    const typed = await typeTextToSchema(member.type, ctx);
    schema = typed.schema;
    optional ||= typed.optional;
  }
  if (nestedClass && !['String', 'Number', 'Boolean', 'Date'].includes(nestedClass)) {
    const nested = await resolveTypeSchema(nestedClass, { ...ctx, depth: ctx.depth + 1 });
    if (nested) schema = schema.type === 'array' ? { type: 'array', items: nested } : nested;
  }

  for (const decorator of decorators) {
    const rawArgs = splitTopLevel(decorator.args).map((arg) => arg.trim());
    const each = hasEachOption(rawArgs);

    if (decorator.name === 'ApiProperty' || decorator.name === 'ApiPropertyOptional') {
      const first = rawArgs[0] ?? '';
      if (first.startsWith('{')) {
        const props = objectLiteralProps(first);
        if (props.get('required')?.trim() === 'false') optional = true;
        const exampleRaw = props.get('example');
        if (exampleRaw !== undefined) {
          const exampleVal = parseLiteralValue(exampleRaw);
          if (exampleVal !== undefined) schema = { ...schema, example: exampleVal };
        }
        const enumRaw = props.get('enum');
        if (enumRaw !== undefined) {
          const list = await resolveLiteralList(enumRaw, ctx.filePath, ctx.loader);
          const enumValues = list ?? (await resolveTypeSchema(enumRaw.trim(), { ...ctx, depth: ctx.depth + 1 }))?.enum;
          if (enumValues && enumValues.length > 0) {
            schema = {
              ...schema,
              ...(schema.type ? {} : { type: typeof enumValues[0] === 'number' ? 'number' : 'string' }),
              enum: enumValues,
            };
          }
        }
      }
      continue;
    }

    const format = VALIDATOR_FORMATS[decorator.name];
    if (format) {
      schema = applyItemOrSelf(schema, each || (schema.type === 'array' && names.has('IsArray')), format);
    }
    if (decorator.name === 'IsIn') {
      const values = await resolveLiteralList(rawArgs[0] ?? '', ctx.filePath, ctx.loader);
      if (values && values.length > 0) {
        const inferredType = typeof values[0] === 'number' ? 'number' : typeof values[0] === 'boolean' ? 'boolean' : 'string';
        schema = applyItemOrSelf(schema, each, {
          ...(!each && schema.type && schema.type !== 'array' ? {} : { type: inferredType }),
          enum: values,
        });
      }
    }
    if (decorator.name === 'IsEnum') {
      const enumSchema = await resolveTypeSchema(rawArgs[0] ?? '', { ...ctx, depth: ctx.depth + 1 });
      if (enumSchema?.enum) schema = applyItemOrSelf(schema, each, { type: 'string', enum: enumSchema.enum });
    }
    if (decorator.name === 'IsArray' && schema.type !== 'array') schema = { type: 'array', items: schema.type ? schema : {} };
  }

  // Restricciones (`@Min(1)`, `@Length(3, 20)`, `@Matches(/^\d+$/)`, `@ArrayMaxSize(3)`, `@Equals('v1')`): los ejemplos las respetan.
  for (const decorator of decorators) {
    const args = splitTopLevel(decorator.args).map((arg) => arg.trim());
    const each = hasEachOption(args);
    const firstLit = parseLiteralValue(args[0] ?? '');
    const secondLit = parseLiteralValue(args[1] ?? '');
    const resolveNum = async (raw: string | undefined, lit: unknown): Promise<number | undefined> => {
      if (typeof lit === 'number') return lit;
      if (!raw) return undefined;
      const resolved = await resolveNumericConstant(raw, ctx.filePath, ctx.loader);
      return resolved ?? undefined;
    };
    const n1 = await resolveNum(args[0], firstLit);
    const n2 = await resolveNum(args[1], secondLit);
    const targetType = each ? schema.items?.type : schema.type;
    const litType: JsonSchema['type'] = typeof firstLit === 'string'
      ? 'string'
      : typeof firstLit === 'number'
        ? 'number'
        : typeof firstLit === 'boolean' ? 'boolean' : undefined;
    const constraints: Partial<JsonSchema> = {
      Min: { minimum: n1 },
      Max: { maximum: n1 },
      IsPositive: { minimum: targetType === 'integer' ? 1 : 0.01 },
      MinLength: { minLength: n1 },
      MaxLength: { maxLength: n1 },
      Length: { minLength: n1, maxLength: n2 },
      ArrayMinSize: { minItems: n1 },
      ArrayMaxSize: { maxItems: n1 },
      Matches: { pattern: /^\/(.+)\/[a-z]*$/s.exec(args[0] ?? '')?.[1] },
      Equals: firstLit !== undefined
        ? { enum: [firstLit], ...(!targetType && litType ? { type: litType } : {}) }
        : {},
    }[decorator.name] ?? {};
    const defined = Object.fromEntries(Object.entries(constraints).filter(([, value]) => value !== undefined));
    if (Object.keys(defined).length > 0) {
      schema = applyItemOrSelf(schema, each && decorator.name !== 'ArrayMinSize' && decorator.name !== 'ArrayMaxSize', defined);
    }
  }

  // @IsDateString()/@IsISO8601()/Date asumen RFC 3339 date-time por defecto, pero si
  // @ApiProperty({ example }) aporta una fecha ISO solo-día (YYYY-MM-DD) hay que refinar a
  // format: 'date' para que el schema y el ejemplo sean válidos entre sí en OpenAPI.
  if (schema.format === 'date-time' && typeof schema.example === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(schema.example)) {
    schema = { ...schema, format: 'date' };
  } else if (
    schema.type === 'array'
    && schema.items?.format === 'date-time'
    && Array.isArray(schema.example)
    && schema.example.length > 0
    && schema.example.every((item) => typeof item === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item))
  ) {
    schema = { ...schema, items: { ...schema.items, format: 'date' } };
  }

  return { schema, optional };
}

/** Lee una expresión de tipo desde `start` hasta el `;` o salto de línea del nivel superior. */
export function readTypeExpression(code: string, start: number): string {
  let depth = 0;
  for (let i = start; i < code.length; i++) {
    const char = code[i];
    if (char === '"' || char === "'" || char === '`') {
      for (i++; i < code.length && code[i] !== char; i++) if (code[i] === '\\') i++;
      continue;
    }
    if ('<({['.includes(char)) depth++;
    else if ('>)}]'.includes(char) && !(char === '>' && code[i - 1] === '=')) depth--;
    else if (depth === 0 && char === ';') return code.slice(start, i);
    else if (depth === 0 && char === '\n') {
      const next = code.slice(i).trimStart()[0];
      if (next !== '|' && next !== '&') return code.slice(start, i);
    }
  }
  return code.slice(start);
}

/** Como `splitTopLevel`, pero también respeta los genéricos (`<...>`) de los tipos TypeScript. */
function splitTypeLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let rest = text;
  for (;;) {
    const index = findTopLevelChar(rest, separator);
    if (index === -1) break;
    parts.push(rest.slice(0, index));
    rest = rest.slice(index + 1);
  }
  parts.push(rest);
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** Convierte un tipo TypeScript escrito en texto a JSON Schema. */
export async function typeTextToSchema(typeText: string, ctx: TypeContext): Promise<{ schema: JsonSchema; optional: boolean }> {
  let text = typeText.trim();
  let optional = false;
  let nullable = false;

  const parts = splitTypeLevel(text, '|').map((part) => part.trim()).filter(Boolean);
  if (parts.length > 1) {
    const rest = parts.filter((part) => {
      if (part === 'undefined') { optional = true; return false; }
      if (part === 'null') { nullable = true; return false; }
      return true;
    });
    const literals = rest.map(parseStringLiteral);
    if (literals.every((literal): literal is string => literal !== null)) {
      return { schema: { type: 'string', enum: literals, ...(nullable ? { nullable } : {}) }, optional };
    }
    text = rest[0] ?? 'unknown';
  }

  const finish = (schema: JsonSchema) => ({ schema: nullable ? { ...schema, nullable } : schema, optional });

  const arrayMatch = /^(.+)\[\]$/.exec(text) ?? /^(?:Array|ReadonlyArray|Set)<([\s\S]+)>$/.exec(text);
  if (arrayMatch) {
    const inner = await typeTextToSchema(arrayMatch[1].replace(/^\((.*)\)$/, '$1'), ctx);
    return finish({ type: 'array', items: inner.schema });
  }

  switch (text) {
    case 'string': return finish({ type: 'string' });
    case 'number': return finish({ type: 'number' });
    case 'bigint': return finish({ type: 'integer' });
    case 'boolean': return finish({ type: 'boolean' });
    case 'Date': return finish({ type: 'string', format: 'date-time' });
    case 'any':
    case 'unknown':
      return finish({});
  }
  // Tipo indexado de array constante (`(typeof ALLOWED_STATUSES)[number]`)
  const constArrayItem = /^\(\s*typeof\s+([\w$]+)\s*\)\s*\[\s*number\s*\]$/.exec(text);
  if (constArrayItem) {
    const values = await resolveLiteralList(constArrayItem[1], ctx.filePath, ctx.loader);
    if (values && values.length > 0) {
      const type = typeof values[0] === 'number' ? 'number' : typeof values[0] === 'boolean' ? 'boolean' : 'string';
      return finish({ type, enum: values });
    }
  }

  // Enum de objeto constante (Prisma 7, patrones "as const"): (typeof X)[keyof typeof X]
  const constEnum = /^\(\s*typeof\s+([\w$]+)\s*\)\s*\[\s*keyof\s+typeof\s+\1\s*\]$/.exec(text);
  if (constEnum) {
    const code = (await ctx.loader.load(ctx.filePath)) ?? '';
    const declaration = new RegExp(`(?:const|let|var)\\s+${constEnum[1].replace(/\$/g, '\\$')}\\s*=\\s*\\{`).exec(code);
    if (declaration) {
      const open = declaration.index + declaration[0].length - 1;
      const values = parseLiteralValue(code.slice(open, findMatching(code, open) + 1));
      if (values && typeof values === 'object') return finish({ type: 'string', enum: Object.values(values) });
    }
  }

  // z.infer<typeof s>, InferType<typeof s> (Yup), v.InferInput<typeof s> (Valibot), Static<typeof s> (TypeBox)
  const schemaInfer = /^(?:(?:z|zod)\.(?:infer|input|output|TypeOf)|(?:[\w$]+\.)?(?:InferType|InferInput|InferOutput|Input|Output|Static))\s*<\s*typeof\s+([\w$]+)\s*>$/.exec(text);
  if (schemaInfer) {
    const schema = (await resolveSchemaByName(schemaInfer[1], ctx.filePath, ctx.loader))
      ?? (await interpretSchema(schemaInfer[1], ctx.filePath, ctx.loader));
    return finish(schema ?? {});
  }

  // Tipos utilitarios
  const utility = /^(Partial|Required|Readonly|Omit|Pick|NonNullable)\s*<([\s\S]+)>$/.exec(text);
  if (utility) {
    const [first, second] = splitTypeLevel(utility[2], ',');
    const inner = (await typeTextToSchema(first, ctx)).schema;
    const keys = (second ?? '').split('|').map((key) => parseStringLiteral(key.trim())).filter((key): key is string => key !== null);
    const filterProps = (keep: (key: string) => boolean): JsonSchema => ({
      ...inner,
      properties: Object.fromEntries(Object.entries(inner.properties ?? {}).filter(([key]) => keep(key))),
      required: inner.required?.filter(keep),
    });
    switch (utility[1]) {
      case 'Partial': return finish(withoutRequired(inner));
      case 'Required': return finish({ ...inner, required: Object.keys(inner.properties ?? {}) });
      case 'Omit': return finish(filterProps((key) => !keys.includes(key)));
      case 'Pick': return finish(filterProps((key) => keys.includes(key)));
      default: return finish(inner);
    }
  }

  // Tipo objeto en línea: { a: string; b?: number }
  if (text.startsWith('{') && text.endsWith('}')) {
    const schema: JsonSchema = { type: 'object', properties: {}, 'x-validated': true };
    const required: string[] = [];
    for (const member of scanClassMembers(text)) {
      if (member.kind !== 'property') continue;
      const property = member.type ? await typeTextToSchema(member.type, ctx) : { schema: {}, optional: false };
      schema.properties![member.name] = property.schema;
      if (!member.optional && !property.optional) required.push(member.name);
    }
    if (required.length > 0) schema.required = required;
    return finish(schema);
  }

  if (/^(Record|Map)</.test(text) || text === 'object') return finish({ type: 'object' });
  const literal = parseStringLiteral(text);
  if (literal !== null) return finish({ type: 'string', enum: [literal] });

  const bound = ctx.typeArgs?.get(text);
  if (bound && ctx.depth < MAX_DEPTH) {
    const resolved = await typeTextToSchema(bound.type, { ...bound.ctx, depth: ctx.depth + 1 });
    optional ||= resolved.optional;
    return finish(resolved.schema);
  }

  const generic = /^([\w$]+)\s*<([\s\S]+)>$/.exec(text);
  if (generic && ctx.depth < MAX_DEPTH) {
    const resolved = await resolveTypeSchema(generic[1], { ...ctx, depth: ctx.depth + 1 }, splitTypeLevel(generic[2], ','));
    if (resolved) return finish(resolved);
  }

  if (/^[\w$]+$/.test(text) && ctx.depth < MAX_DEPTH) {
    const resolved = await resolveTypeSchema(text, { ...ctx, depth: ctx.depth + 1 });
    if (resolved) return finish(resolved);
  }
  return finish({});
}

function parseGenericParams(rawParams: string, rawArgs: string[] | undefined, callerCtx: TypeContext): Map<string, { type: string; ctx: TypeContext }> | undefined {
  const params = splitTypeLevel(rawParams, ',');
  if (params.length === 0) return undefined;
  const map = new Map<string, { type: string; ctx: TypeContext }>();
  params.forEach((param, idx) => {
    const [lhs, defaultType] = param.split('=').map((s) => s.trim());
    const name = /^([\w$]+)/.exec(lhs)?.[1];
    const arg = rawArgs?.[idx]?.trim() || defaultType;
    if (name && arg) map.set(name, { type: arg, ctx: callerCtx });
  });
  return map.size > 0 ? map : undefined;
}

/** Resuelve un nombre de tipo (clase DTO, enum, alias de unión de literales o schema Zod) a JSON Schema. */
export async function resolveTypeSchema(name: string, ctx: TypeContext, rawTypeArgs?: string[]): Promise<JsonSchema | null> {
  if (!name || ctx.depth > MAX_DEPTH) return null;
  const found = await locate(name, ctx);
  if (!found) {
    // Si el tipo proviene de `@prisma/client`, buscar `enum Name { ... }` en `prisma/schema.prisma`.
    const enums = await loadPrismaEnums(ctx.loader, ctx.filePath);
    const prismaValues = enums.get(name);
    if (prismaValues) return { type: 'string', enum: prismaValues };
    return (await resolveSchemaByName(name, ctx.filePath, ctx.loader))
      ?? (await interpretSchema(name, ctx.filePath, ctx.loader));
  }
  const escaped = found.name.replace(/\$/g, '\\$');
  const genericHeader = new RegExp(`(?:type|interface|class)\\s+${escaped}\\s*<([^>]+)>`).exec(found.code);
  const typeArgs = genericHeader ? parseGenericParams(genericHeader[1], rawTypeArgs, ctx) : undefined;
  const local: TypeContext = { ...ctx, filePath: found.filePath, ...(typeArgs ? { typeArgs } : {}) };

  const enumMatch = new RegExp(`enum\\s+${escaped}\\s*\\{`).exec(found.code);
  if (enumMatch) {
    const open = enumMatch.index + enumMatch[0].length - 1;
    const body = found.code.slice(open + 1, findMatching(found.code, open));
    const values = splitTopLevel(body).map((entry) => {
      const [key, value] = entry.split('=').map((part) => part.trim());
      return value !== undefined ? parseLiteralValue(value) ?? key : key;
    });
    return { type: typeof values[0] === 'number' ? 'number' : 'string', enum: values };
  }

  const alias = new RegExp(`type\\s+${escaped}\\s*(?:<[^>]*>)?\\s*=\\s*`).exec(found.code);
  if (alias) return (await typeTextToSchema(readTypeExpression(found.code, alias.index + alias[0].length), local)).schema;

  const declaration = findClass(found.code, found.name) ?? findInterface(found.code, found.name);
  if (!declaration) return null;

  let schema: JsonSchema = { type: 'object', properties: {}, 'x-validated': true };
  const base = await heritageSchema(declaration.heritage, local);
  if (base) schema = mergeObjects(schema, base);

  const required: string[] = [];
  for (const member of scanClassMembers(declaration.body)) {
    if (member.kind !== 'property') continue;
    const property = await propertySchema(member, local);
    schema.properties![member.name] = property.schema;
    if (!property.optional) required.push(member.name);
  }
  return mergeObjects(schema, { required });
}

function findInterface(code: string, name: string): ClassDeclaration | null {
  const match = new RegExp(`interface\\s+${name.replace(/\$/g, '\\$')}\\b(?:\\s*<[^>]*>)?([^{]*)\\{`).exec(code);
  if (!match) return null;
  const open = match.index + match[0].length - 1;
  const close = findMatching(code, open);
  if (close === -1) return null;
  return { name, heritage: match[1].trim(), decorators: [], body: code.slice(open, close + 1), start: match.index };
}
