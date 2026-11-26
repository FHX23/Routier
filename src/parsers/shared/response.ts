import type { JsonSchema, ResponseMetadata } from '../../types.js';
import { findFunction, findMatching, findTopLevelChar, objectLiteralProps, parseImports, parseLiteralValue, resolveExportedLocal, splitTopLevel, type ParamInfo } from './code.js';
import { typeTextToSchema } from './classes.js';
import { interpretSchema } from './schemas.js';
import type { SourceLoader } from './source.js';
import { resolveSchemaByName } from './zod.js';

/**
 * Inferencia estática de códigos de estado y schemas de respuesta.
 * Sigue el principio "mejor callar que inventar": solo documenta un schema cuando proviene
 * de un tipo/validador explícito o de un objeto literal cuyas propiedades tienen tipos conocidos.
 */

const OPAQUE_RETURN_TYPES = new Set([
  'void', 'undefined', 'never', 'any', 'unknown', 'object',
  'Response', 'NextResponse', 'StreamableFile', 'Buffer', 'Uint8Array', 'Readable',
]);

function hasConcreteSchema(schema: JsonSchema | null | undefined): schema is JsonSchema {
  return Boolean(schema && (schema.type || schema.properties || schema.enum || schema.anyOf));
}

/** Desenvuelve `Promise<T>`, `Observable<T>` y `NextResponse<T>` / `TypedResponse<T>`. */
export function unwrapReturnType(typeText: string | undefined): string | null {
  if (!typeText) return null;
  let current = typeText.trim();
  for (let i = 0; i < 3; i++) {
    const wrapper = /^(?:Promise|Observable|NextResponse|TypedResponse)\s*<\s*([\s\S]+)\s*>$/.exec(current);
    if (!wrapper) break;
    current = wrapper[1].trim();
  }
  if (!current || OPAQUE_RETURN_TYPES.has(current)) return null;
  return current;
}

function splitGenericArgs(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  for (;;) {
    const comma = findTopLevelChar(rest, ',');
    if (comma === -1) break;
    parts.push(rest.slice(0, comma).trim());
    rest = rest.slice(comma + 1);
  }
  parts.push(rest.trim());
  return parts.filter(Boolean);
}

/** Extrae `ResBody` de `(req: Request<Params, ResBody>, res: Response<ResBody>)` en Express. */
export function extractExpressResType(params: ParamInfo[]): string | null {
  const resType = params[1]?.type?.trim();
  if (resType) {
    const match = /^(?:[\w$]+\.)?Response\s*<\s*([\s\S]+)\s*>$/.exec(resType);
    if (match) {
      const first = splitGenericArgs(match[1])[0];
      if (first && !OPAQUE_RETURN_TYPES.has(first)) return first;
    }
  }
  const reqType = params[0]?.type?.trim();
  if (reqType) {
    const match = /^(?:[\w$]+\.)?Request\s*<\s*([\s\S]+)\s*>$/.exec(reqType);
    if (match) {
      const resBody = splitGenericArgs(match[1])[1];
      if (resBody && !OPAQUE_RETURN_TYPES.has(resBody)) return resBody;
    }
  }
  return null;
}

async function resolveTypedSchema(typeText: string, filePath: string, loader: SourceLoader): Promise<JsonSchema | null> {
  const { schema } = await typeTextToSchema(typeText, { filePath, loader, depth: 0 });
  return hasConcreteSchema(schema) ? schema : null;
}

async function calleeReturnSchema(callee: string, handlerFile: string, loader: SourceLoader): Promise<JsonSchema | null> {
  const code = await loader.load(handlerFile);
  if (!code) return null;
  const local = findFunction(code, callee);
  if (local?.returnType) {
    const unwrapped = unwrapReturnType(local.returnType);
    return unwrapped ? resolveTypedSchema(unwrapped, handlerFile, loader) : null;
  }
  const binding = parseImports(code).get(callee);
  if (!binding) return null;
  const target = loader.resolve(handlerFile, binding.specifier);
  const targetCode = target ? await loader.load(target) : null;
  if (!target || !targetCode) return null;
  const name = binding.imported === 'default' ? resolveExportedLocal(targetCode, 'default') : binding.imported;
  const fn = name ? findFunction(targetCode, name) : null;
  const unwrapped = unwrapReturnType(fn?.returnType);
  return unwrapped ? resolveTypedSchema(unwrapped, target, loader) : null;
}

/**
 * Infere el schema de una expresión enviada en una respuesta (`NextResponse.json(x)`, `res.json(x)`).
 * Si alguna propiedad de un objeto literal no tiene tipo determinista, devuelve `null` para no inventar `{}`.
 */
export async function inferPayloadSchema(
  expr: string,
  handlerBody: string,
  filePath: string,
  loader: SourceLoader,
  depth = 0,
): Promise<JsonSchema | null> {
  if (depth > 4) return null;
  const trimmed = expr.trim();
  if (!trimmed || trimmed === 'null' || trimmed === 'undefined') return null;

  // Cast explícito en línea: `data as UserDto`
  const asMatch = /^([\s\S]+?)\s+as\s+([A-Za-z_$][\w$.<>\[\]\s|,]*)$/.exec(trimmed);
  if (asMatch && asMatch[2].trim() !== 'const') {
    const casted = await resolveTypedSchema(asMatch[2].trim(), filePath, loader);
    if (casted) return casted;
  }

  // Objeto literal: solo se acepta cuando TODAS sus propiedades tienen un schema conocido.
  if (trimmed.startsWith('{') && findMatching(trimmed, 0) === trimmed.length - 1) {
    const props = objectLiteralProps(trimmed);
    if (props.size === 0) return null;
    const properties: Record<string, JsonSchema> = {};
    for (const [key, valueExpr] of props) {
      const propSchema = await inferPayloadSchema(valueExpr, handlerBody, filePath, loader, depth + 1);
      if (!propSchema) return null;
      properties[key] = propSchema;
    }
    const keys = Object.keys(properties);
    return { type: 'object', properties, required: keys, 'x-validated': true };
  }

  // Array literal con elementos tipables (`[{ ok: true }]`): un `[]` vacío no revela el tipo del ítem.
  if (trimmed.startsWith('[') && findMatching(trimmed, 0) === trimmed.length - 1) {
    const items = splitTopLevel(trimmed.slice(1, -1));
    if (items.length === 0) return null;
    const itemSchema = await inferPayloadSchema(items[0], handlerBody, filePath, loader, depth + 1);
    return itemSchema ? { type: 'array', items: itemSchema } : null;
  }

  const literal = parseLiteralValue(trimmed);
  if (typeof literal === 'string') return { type: 'string' };
  if (typeof literal === 'number') return { type: 'number' };
  if (typeof literal === 'boolean') return { type: 'boolean' };

  // Variable local tipada (`const project: ProjectSummary = ...`) o salida de validador/función tipada.
  if (/^[\w$]+$/.test(trimmed)) {
    const escaped = trimmed.replace(/\$/g, '\\$');
    const typedDecl = new RegExp(`(?:const|let|var)\\s+${escaped}\\s*:\\s*([^=;]+?)\\s*=`).exec(handlerBody);
    if (typedDecl) {
      const schema = await resolveTypedSchema(typedDecl[1].trim(), filePath, loader);
      if (schema) return schema;
    }

    const parsedDecl = new RegExp(`(?:const|let|var)\\s+${escaped}\\s*=\\s*(?:await\\s+)?([\\w$]+)\\s*\\.\\s*(?:parse|parseAsync|validate|validateSync)\\s*\\(`).exec(handlerBody);
    if (parsedDecl && !['JSON', 'Date', 'Number'].includes(parsedDecl[1])) {
      const schema = (await resolveSchemaByName(parsedDecl[1], filePath, loader))
        ?? (await interpretSchema(parsedDecl[1], filePath, loader));
      if (hasConcreteSchema(schema)) return schema;
    }

    const callDecl = new RegExp(`(?:const|let|var)\\s+${escaped}\\s*=\\s*(?:await\\s+)?([\\w$]+)\\s*\\(`).exec(handlerBody);
    if (callDecl) {
      const schema = await calleeReturnSchema(callDecl[1], filePath, loader);
      if (schema) return schema;
    }
  }

  return null;
}

function validStatus(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;
}

/** Respuestas inferidas en handlers estilo Fetch API (Next.js App Router). */
export async function inferFetchResponses(
  handlerBody: string,
  returnType: string | undefined,
  filePath: string,
  loader: SourceLoader,
): Promise<Record<number, ResponseMetadata> | undefined> {
  const responses: Record<number, ResponseMetadata> = {};

  const unwrapped = unwrapReturnType(returnType);
  if (unwrapped) {
    const schema = await resolveTypedSchema(unwrapped, filePath, loader);
    if (schema) responses[200] = { schema };
  }

  // NextResponse.json(payload, { status: 201 }) / Response.json(payload)
  for (const match of handlerBody.matchAll(/\b(?:NextResponse|Response)\s*\.\s*json\s*\(/g)) {
    const open = match.index! + match[0].length - 1;
    const close = findMatching(handlerBody, open);
    if (close === -1) continue;
    const args = splitTopLevel(handlerBody.slice(open + 1, close));
    const rawStatus = args[1] ? parseLiteralValue(objectLiteralProps(args[1]).get('status') ?? '') : undefined;
    const status = validStatus(rawStatus) ?? 200;
    const schema = args[0] ? await inferPayloadSchema(args[0], handlerBody, filePath, loader) : null;

    if (schema && !responses[status]?.schema) {
      responses[status] = { ...responses[status], schema };
    } else if (status !== 200) {
      responses[status] ??= {};
    }
  }

  // new Response(null, { status: 204 }) / new NextResponse(null, { status: 204 })
  for (const match of handlerBody.matchAll(/new\s+(?:NextResponse|Response)\s*\(/g)) {
    const open = match.index! + match[0].length - 1;
    const close = findMatching(handlerBody, open);
    if (close === -1) continue;
    const args = splitTopLevel(handlerBody.slice(open + 1, close));
    const rawStatus = args[1] ? parseLiteralValue(objectLiteralProps(args[1]).get('status') ?? '') : undefined;
    const status = validStatus(rawStatus);
    if (status && status !== 200) {
      responses[status] ??= {};
    }
  }

  return Object.keys(responses).length > 0 ? responses : undefined;
}

/** Respuestas inferidas en handlers estilo Node (Express, Fastify y Next.js Pages Router). */
export async function inferNodeResponses(
  handlerBody: string,
  params: ParamInfo[],
  returnType: string | undefined,
  filePath: string,
  loader: SourceLoader,
): Promise<Record<number, ResponseMetadata> | undefined> {
  const responses: Record<number, ResponseMetadata> = {};

  const declaredType = extractExpressResType(params) ?? unwrapReturnType(returnType);
  if (declaredType) {
    const schema = await resolveTypedSchema(declaredType, filePath, loader);
    if (schema) responses[200] = { schema };
  }

  // res.sendStatus(204)
  for (const match of handlerBody.matchAll(/\b(?:res|response|reply)\s*\.\s*sendStatus\s*\(\s*(\d{3})\s*\)/g)) {
    const status = validStatus(Number(match[1]));
    if (status) responses[status] ??= {};
  }

  // res.status(201).json(payload), res.status(204).end(), reply.code(204).send()
  const chainedRanges: [number, number][] = [];
  for (const match of handlerBody.matchAll(/\b(?:res|response|reply)\s*\.\s*(?:status|code)\s*\(\s*(\d{3})\s*\)\s*\.\s*(json|send|end)\s*\(/g)) {
    const open = match.index! + match[0].length - 1;
    const close = findMatching(handlerBody, open);
    if (close === -1) continue;
    chainedRanges.push([match.index!, close]);
    const status = validStatus(Number(match[1]));
    if (!status) continue;
    const verb = match[2];
    const arg = splitTopLevel(handlerBody.slice(open + 1, close))[0];
    const schema = verb !== 'end' && status !== 204 && arg
      ? await inferPayloadSchema(arg, handlerBody, filePath, loader)
      : null;

    if (schema && !responses[status]?.schema) {
      responses[status] = { ...responses[status], schema };
    } else if (status !== 200) {
      responses[status] ??= {};
    }
  }

  // res.json(payload) directo (código 200) cuando el payload tiene un schema determinista.
  for (const match of handlerBody.matchAll(/\b(?:res|response)\s*\.\s*json\s*\(/g)) {
    const pos = match.index!;
    if (chainedRanges.some(([start, end]) => pos >= start && pos <= end)) continue;
    const open = pos + match[0].length - 1;
    const close = findMatching(handlerBody, open);
    if (close === -1) continue;
    const arg = splitTopLevel(handlerBody.slice(open + 1, close))[0];
    if (!arg || responses[200]?.schema) continue;
    const schema = await inferPayloadSchema(arg, handlerBody, filePath, loader);
    if (schema) responses[200] = { ...responses[200], schema };
  }

  return Object.keys(responses).length > 0 ? responses : undefined;
}
