import type { JsonSchema, ResponseMetadata } from '../../types.js';
import { findFunction, findMatching, findTopLevelChar, objectLiteralProps, parseImports, parseLiteralValue, parseStringLiteral, resolveExportedLocal, splitTopLevel, type FunctionInfo, type ParamInfo } from './code.js';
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

async function resolveCalleeFunction(
  callee: string,
  handlerFile: string,
  loader: SourceLoader,
  handlerBody = '',
): Promise<(FunctionInfo & { filePath: string }) | null> {
  const parts = callee.split('.').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const code = (await loader.load(handlerFile)) ?? handlerBody;
  if (!code) return null;
  const fnName = parts[parts.length - 1];

  if (parts.length === 1) {
    const local = findFunction(code, fnName);
    if (local) return { ...local, filePath: handlerFile };
    const binding = parseImports(code).get(fnName);
    if (!binding) return null;
    const target = loader.resolve(handlerFile, binding.specifier);
    const targetCode = target ? await loader.load(target) : null;
    if (!target || !targetCode) return null;
    const name = binding.imported === 'default'
      ? resolveExportedLocal(targetCode, 'default') ?? fnName
      : resolveExportedLocal(targetCode, binding.imported) ?? binding.imported;
    const fn = name ? findFunction(targetCode, name) : null;
    return fn ? { ...fn, filePath: target } : null;
  }

  let importKey = parts[0];
  if (parts[0] === 'this' && parts.length === 3) {
    const property = parts[1].replace(/\$/g, '\\$');
    const typeMatch = new RegExp(`(?:private|public|protected|readonly)\\s+(?:readonly\\s+)?${property}\\s*:\\s*([\\w$]+)`).exec(code)
      ?? new RegExp(`\\b${property}\\s*[!?]?\\s*:\\s*([\\w$]+)`).exec(code);
    if (!typeMatch) return null;
    importKey = typeMatch[1];
  } else {
    const instance = new RegExp(`(?:const|let|var)\\s+${parts[0].replace(/\$/g, '\\$')}\\s*=\\s*new\\s+([\\w$]+)`).exec(code);
    if (instance) importKey = instance[1];
  }

  const binding = parseImports(code).get(importKey);
  if (!binding) return null;
  const target = loader.resolve(handlerFile, binding.specifier);
  const targetCode = target ? await loader.load(target) : null;
  if (!target || !targetCode) return null;
  const fn = findFunction(targetCode, fnName);
  return fn ? { ...fn, filePath: target } : null;
}

export async function calleeReturnSchema(callee: string, handlerFile: string, loader: SourceLoader, handlerBody = ''): Promise<JsonSchema | null> {
  const fn = await resolveCalleeFunction(callee, handlerFile, loader, handlerBody);
  const unwrapped = unwrapReturnType(fn?.returnType);
  return unwrapped && fn ? resolveTypedSchema(unwrapped, fn.filePath, loader) : null;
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
  seen: Set<string> = new Set(),
): Promise<JsonSchema | null> {
  if (depth > 4) return null;
  let trimmed = expr.trim();
  if (!trimmed || trimmed === 'null' || trimmed === 'undefined') return null;

  // Desenvolver `JSON.stringify(x)`
  const stringify = /^JSON\s*\.\s*stringify\s*\(([\s\S]+)\)$/.exec(trimmed);
  if (stringify) trimmed = stringify[1].trim();

  // Cast explícito en línea: `data as UserDto`
  const asMatch = /^([\s\S]+?)\s+as\s+([A-Za-z_$][\w$.<>\[\]\s|,]*)$/.exec(trimmed);
  if (asMatch && asMatch[2].trim() !== 'const') {
    const casted = await resolveTypedSchema(asMatch[2].trim(), filePath, loader);
    if (casted) return casted;
  }

  // Template literal (`hello ${name}`) -> string
  if (/^`[\s\S]*`$/.test(trimmed)) return { type: 'string' };

  // Expresiones deterministas frecuentes en respuestas
  if (/^new\s+Date\s*\([^)]*\)\s*\.\s*toISOString\s*\(\s*\)$/.test(trimmed)) {
    return { type: 'string', format: 'date-time' };
  }
  if (/^(?:Date\s*\.\s*now\s*\(\s*\)|process\s*\.\s*uptime\s*\(\s*\)|Math\s*\.\s*[\w$]+\s*\(|(?:Number|parseInt|parseFloat)\s*\(|[\w$.]+\.length$)/.test(trimmed)) {
    return { type: 'number' };
  }
  if (/^(?:String\s*\(|[\w$.]+\s*\.\s*(?:toString|trim|toLowerCase|toUpperCase|join)\s*\()/.test(trimmed)) {
    return { type: 'string' };
  }
  if (/^Boolean\s*\(/.test(trimmed)) return { type: 'boolean' };

  // Objeto literal (con soporte para spreads `{ ...base, ok: true }`): todas las propiedades deben tener schema conocido.
  if (trimmed.startsWith('{') && findMatching(trimmed, 0) === trimmed.length - 1) {
    const parts = splitTopLevel(trimmed.slice(1, -1));
    if (parts.length === 0) return null;
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const part of parts) {
      if (part.startsWith('...')) {
        const spreadSchema = await inferPayloadSchema(part.slice(3), handlerBody, filePath, loader, depth + 1, seen);
        if (!spreadSchema?.properties) return null;
        Object.assign(properties, spreadSchema.properties);
        if (spreadSchema.required) required.push(...spreadSchema.required);
        continue;
      }
      const colon = findTopLevelChar(part, ':');
      let key: string;
      let valueExpr: string;
      if (colon === -1) {
        if (!/^[\w$]+$/.test(part)) return null;
        key = part;
        valueExpr = part;
      } else {
        const rawKey = part.slice(0, colon);
        key = parseStringLiteral(rawKey) ?? rawKey.trim();
        valueExpr = part.slice(colon + 1).trim();
      }
      const propSchema = await inferPayloadSchema(valueExpr, handlerBody, filePath, loader, depth + 1, seen);
      if (!propSchema) return null;
      properties[key] = propSchema;
      required.push(key);
    }
    if (Object.keys(properties).length === 0) return null;
    return { type: 'object', properties, required: [...new Set(required)], 'x-validated': true };
  }

  // Array literal con elementos tipables (`[{ ok: true }]`): un `[]` vacío no revela el tipo del ítem.
  if (trimmed.startsWith('[') && findMatching(trimmed, 0) === trimmed.length - 1) {
    const items = splitTopLevel(trimmed.slice(1, -1));
    if (items.length === 0) return null;
    const itemSchema = await inferPayloadSchema(items[0], handlerBody, filePath, loader, depth + 1, seen);
    return itemSchema ? { type: 'array', items: itemSchema } : null;
  }

  const literal = parseLiteralValue(trimmed);
  if (typeof literal === 'string') return { type: 'string' };
  if (typeof literal === 'number') return { type: 'number' };
  if (typeof literal === 'boolean') return { type: 'boolean' };

  // Variable local tipada (`const project: ProjectSummary = ...`), validador o expresión determinista.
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

    const callDecl = new RegExp(`(?:const|let|var)\\s+${escaped}\\s*=\\s*(?:await\\s+)?((?:this\\s*\\.\\s*)?[\\w$]+(?:\\s*\\.\\s*[\\w$]+)*)\\s*\\(`).exec(handlerBody);
    if (callDecl) {
      const schema = await calleeReturnSchema(callDecl[1].replace(/\s+/g, ''), filePath, loader, handlerBody);
      if (schema) return schema;
    }

    if (!seen.has(trimmed)) {
      const valDecl = new RegExp(`(?:const|let|var)\\s+${escaped}\\s*=\\s*([^;\\n]+)`).exec(handlerBody);
      if (valDecl) {
        const nextSeen = new Set(seen).add(trimmed);
        const schema = await inferPayloadSchema(valDecl[1].trim(), handlerBody, filePath, loader, depth + 1, nextSeen);
        if (schema) return schema;
      }
    }
  }

  return null;
}

function validStatus(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;
}

const HTTP_STATUS_NAMES: Record<string, number> = {
  OK: 200, CREATED: 201, ACCEPTED: 202, NO_CONTENT: 204,
  MOVED_PERMANENTLY: 301, FOUND: 302, SEE_OTHER: 303, TEMPORARY_REDIRECT: 307, PERMANENT_REDIRECT: 308,
  BAD_REQUEST: 400, UNAUTHORIZED: 401, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409,
  UNPROCESSABLE_ENTITY: 422, INTERNAL_SERVER_ERROR: 500, SERVICE_UNAVAILABLE: 503,
};

function resolveStatusCodes(expr: string, handlerBody: string, depth = 0, seen: Set<string> = new Set()): number[] {
  if (depth > 3) return [];
  const trimmed = expr.trim();
  if (!trimmed) return [];

  const lit = validStatus(parseLiteralValue(trimmed));
  if (lit !== null) return [lit];

  const httpEnum = /^HttpStatus\s*\.\s*([A-Z_]+)$/.exec(trimmed);
  if (httpEnum && HTTP_STATUS_NAMES[httpEnum[1]]) return [HTTP_STATUS_NAMES[httpEnum[1]]];

  const qMark = findTopLevelChar(trimmed, '?');
  if (qMark !== -1) {
    const colon = findTopLevelChar(trimmed.slice(qMark + 1), ':');
    if (colon !== -1) {
      const left = trimmed.slice(qMark + 1, qMark + 1 + colon);
      const right = trimmed.slice(qMark + 1 + colon + 1);
      return [...new Set([
        ...resolveStatusCodes(left, handlerBody, depth + 1, seen),
        ...resolveStatusCodes(right, handlerBody, depth + 1, seen),
      ])];
    }
  }

  if (/^[\w$]+$/.test(trimmed) && !seen.has(trimmed)) {
    const nextSeen = new Set(seen).add(trimmed);
    const escaped = trimmed.replace(/\$/g, '\\$');
    const codes: number[] = [];
    for (const match of handlerBody.matchAll(new RegExp(`(?:const|let|var)\\s+${escaped}\\s*(?::[^=]+)?=\\s*([^;\\n]+)`, 'g'))) {
      codes.push(...resolveStatusCodes(match[1], handlerBody, depth + 1, nextSeen));
    }
    for (const match of handlerBody.matchAll(new RegExp(`(?<![\\w$.])${escaped}\\s*=\\s*([^=;\\n]+)`, 'g'))) {
      codes.push(...resolveStatusCodes(match[1], handlerBody, depth + 1, nextSeen));
    }
    return [...new Set(codes)];
  }
  return [];
}

function mergeResponses(target: Record<number, ResponseMetadata>, source: Record<number, ResponseMetadata> | undefined) {
  if (!source) return;
  for (const [key, info] of Object.entries(source)) {
    const code = Number(key);
    if (info.schema && !target[code]?.schema) {
      target[code] = { ...target[code], ...info };
    } else {
      target[code] ??= info;
    }
  }
}

function substituteCallArgs(fn: FunctionInfo, callArgs: string[]): string {
  let body = fn.body;
  fn.params.forEach((param, idx) => {
    if (!param.name) return;
    const rawArg = callArgs[idx]?.trim();
    const argVal = rawArg && rawArg !== 'undefined' ? rawArg : param.defaultValue;
    if (argVal && !['res', 'response', 'reply', 'req', 'request'].includes(argVal)) {
      const escaped = param.name.replace(/\$/g, '\\$');
      // Expandir shorthand `{ status }` -> `{ status: status }` antes de sustituir el valor.
      body = body.replace(
        new RegExp(`([{,]\\s*)${escaped}(?=\\s*[,}])`, 'g'),
        (_, prefix: string) => `${prefix}${param.name}: ${param.name}`,
      );
      // Usar función de reemplazo para que `$` en `argVal` no active patrones (`$&`, `$$`).
      body = body.replace(new RegExp(`(?<!\\.)\\b${escaped}\\b(?!\\s*:)`, 'g'), () => argVal);
    }
  });
  return body;
}

const SKIP_HELPERS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'await', 'typeof', 'new', 'JSON', 'Object', 'Array', 'Math', 'Date', 'Promise', 'Number', 'String', 'Boolean', 'NextResponse', 'Response']);

/** Respuestas inferidas en handlers estilo Fetch API (Next.js App Router). */
export async function inferFetchResponses(
  handlerBody: string,
  returnType: string | undefined,
  filePath: string,
  loader: SourceLoader,
  depth = 0,
  seen: Set<string> = new Set(),
): Promise<Record<number, ResponseMetadata> | undefined> {
  const responses: Record<number, ResponseMetadata> = {};

  const unwrapped = unwrapReturnType(returnType);
  if (unwrapped) {
    const schema = await resolveTypedSchema(unwrapped, filePath, loader);
    if (schema) responses[200] = { schema };
  }

  const statusFromInit = (initArg: string | undefined): number[] => {
    if (!initArg) return [];
    const trimmed = initArg.trim();
    let propsText = trimmed;
    if (/^[\w$]+$/.test(trimmed)) {
      const initDecl = new RegExp(`(?:const|let|var)\\s+${trimmed.replace(/\$/g, '\\$')}\\s*=\\s*(\\{[\\s\\S]*?\\})`).exec(handlerBody);
      if (initDecl) propsText = initDecl[1];
    }
    if (!propsText.startsWith('{')) return [];
    const statusExpr = objectLiteralProps(propsText).get('status');
    return statusExpr ? resolveStatusCodes(statusExpr, handlerBody) : [];
  };

  // NextResponse.json(payload, { status: 201 }) / Response.json(payload)
  for (const match of handlerBody.matchAll(/\b(?:NextResponse|Response)\s*\.\s*json\s*\(/g)) {
    const open = match.index! + match[0].length - 1;
    const close = findMatching(handlerBody, open);
    if (close === -1) continue;
    const args = splitTopLevel(handlerBody.slice(open + 1, close));
    const resolvedStatuses = statusFromInit(args[1]);
    const statuses = resolvedStatuses.length > 0 ? resolvedStatuses : [200];
    const schema = args[0] ? await inferPayloadSchema(args[0], handlerBody, filePath, loader) : null;

    for (const status of statuses) {
      if (schema && !responses[status]?.schema) {
        responses[status] = { ...responses[status], schema };
      } else {
        responses[status] ??= {};
      }
    }
  }

  // new Response(null, { status: 204 }) / new NextResponse('ok', { status: 200 })
  for (const match of handlerBody.matchAll(/new\s+(NextResponse|Response)\s*\(/g)) {
    const open = match.index! + match[0].length - 1;
    const close = findMatching(handlerBody, open);
    if (close === -1) continue;
    const args = splitTopLevel(handlerBody.slice(open + 1, close));
    const resolvedStatuses = statusFromInit(args[1]);
    const statuses = resolvedStatuses.length > 0 ? resolvedStatuses : [200];
    for (const status of statuses) {
      const schema = status !== 204 && args[0] ? await inferPayloadSchema(args[0], handlerBody, filePath, loader) : null;
      if (schema && !responses[status]?.schema) {
        responses[status] = { ...responses[status], schema };
      } else {
        responses[status] ??= {};
      }
    }
  }

  // Wrappers compartidos de respuesta (`okResponse(data)`, `errorResponse('msg', 422)`).
  if (depth < 2) {
    for (const match of handlerBody.matchAll(/(?<![\w$.])([\w$]+)\s*\(/g)) {
      const name = match[1];
      if (SKIP_HELPERS.has(name)) continue;
      const open = match.index! + match[0].length - 1;
      const close = findMatching(handlerBody, open);
      if (close === -1) continue;
      const callArgs = splitTopLevel(handlerBody.slice(open + 1, close));
      const key = `${filePath}#fetch#${name}#${callArgs.join(',')}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const fn = await resolveCalleeFunction(name, filePath, loader, handlerBody);
      if (!fn) continue;
      const fnFileCode = (await loader.load(fn.filePath)) ?? '';
      const producesResponse =
        /\b(?:NextResponse|Response)\b/.test(fn.body)
        || /\bResponse\b/.test(fn.returnType ?? '')
        || (depth === 0 && /\b(?:NextResponse|Response)\b/.test(fnFileCode) && /\b[\w$]+\s*\(/.test(fn.body));
      if (!producesResponse) continue;
      const body = substituteCallArgs(fn, callArgs);
      const nested = await inferFetchResponses(body, fn.returnType, fn.filePath, loader, depth + 1, seen);
      mergeResponses(responses, nested);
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
  depth = 0,
  seen: Set<string> = new Set(),
): Promise<Record<number, ResponseMetadata> | undefined> {
  const responses: Record<number, ResponseMetadata> = {};

  const declaredType = extractExpressResType(params) ?? unwrapReturnType(returnType);
  if (declaredType) {
    const schema = await resolveTypedSchema(declaredType, filePath, loader);
    if (schema) responses[200] = { schema };
  }

  // res.sendStatus(204)
  for (const match of handlerBody.matchAll(/\b(?:res|response|reply)\s*\.\s*sendStatus\s*\(([^)]+)\)/g)) {
    for (const status of resolveStatusCodes(match[1], handlerBody)) {
      responses[status] ??= {};
    }
  }

  // res.writeHead(200, ...)
  for (const match of handlerBody.matchAll(/\b(?:res|response)\s*\.\s*writeHead\s*\(/g)) {
    const open = match.index! + match[0].length - 1;
    const close = findMatching(handlerBody, open);
    if (close === -1) continue;
    const firstArg = splitTopLevel(handlerBody.slice(open + 1, close))[0] ?? '';
    for (const status of resolveStatusCodes(firstArg, handlerBody)) {
      responses[status] ??= {};
    }
  }

  // res.sendFile(...)
  if (/\b(?:res|response)\s*\.\s*sendFile\s*\(/.test(handlerBody)) {
    responses[200] ??= {};
  }

  // res.status(expr).json(payload), res.status(204).end(), reply.code(204).send()
  const chainedRanges: [number, number][] = [];
  for (const match of handlerBody.matchAll(/\b(?:res|response|reply)\s*\.\s*(?:status|code)\s*\(/g)) {
    const statusOpen = match.index! + match[0].length - 1;
    const statusClose = findMatching(handlerBody, statusOpen);
    if (statusClose === -1) continue;
    const statusExpr = handlerBody.slice(statusOpen + 1, statusClose);
    const afterStatus = /^\s*\.\s*(json|send|end)\s*\(/.exec(handlerBody.slice(statusClose + 1));
    if (!afterStatus) continue;
    const open = statusClose + 1 + afterStatus[0].length - 1;
    const close = findMatching(handlerBody, open);
    if (close === -1) continue;
    chainedRanges.push([match.index!, close]);

    const statuses = resolveStatusCodes(statusExpr, handlerBody);
    const verb = afterStatus[1];
    const arg = splitTopLevel(handlerBody.slice(open + 1, close))[0];
    for (const status of statuses) {
      const schema = verb !== 'end' && status !== 204 && arg
        ? await inferPayloadSchema(arg, handlerBody, filePath, loader)
        : null;
      if (schema && !responses[status]?.schema) {
        responses[status] = { ...responses[status], schema };
      } else {
        responses[status] ??= {};
      }
    }
  }

  // res.json(payload) / res.send(payload) directos (código 200)
  for (const match of handlerBody.matchAll(/\b(?:res|response)\s*\.\s*(json|send)\s*\(/g)) {
    const pos = match.index!;
    if (chainedRanges.some(([start, end]) => pos >= start && pos <= end)) continue;
    const open = pos + match[0].length - 1;
    const close = findMatching(handlerBody, open);
    if (close === -1) continue;
    const arg = splitTopLevel(handlerBody.slice(open + 1, close))[0];
    if (!arg || responses[200]?.schema) continue;
    const schema = await inferPayloadSchema(arg, handlerBody, filePath, loader);
    if (schema) {
      responses[200] = { ...responses[200], schema };
    } else if (Object.keys(responses).some((code) => code.startsWith('2'))) {
      responses[200] ??= {};
    }
  }

  // Helpers de respuesta entre archivos (`sendJson(res, 201, payload)`).
  if (depth < 2) {
    for (const match of handlerBody.matchAll(/(?<![\w$.])([\w$]+)\s*\(/g)) {
      const name = match[1];
      if (SKIP_HELPERS.has(name)) continue;
      const open = match.index! + match[0].length - 1;
      const close = findMatching(handlerBody, open);
      if (close === -1) continue;
      const callArgs = splitTopLevel(handlerBody.slice(open + 1, close));
      if (!callArgs.some((a) => /^(?:res|response|reply)$/.test(a.trim()))) continue;
      const key = `${filePath}#node#${name}#${callArgs.join(',')}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const fn = await resolveCalleeFunction(name, filePath, loader, handlerBody);
      if (!fn) continue;
      const body = substituteCallArgs(fn, callArgs);
      const nested = await inferNodeResponses(body, fn.params, fn.returnType, fn.filePath, loader, depth + 1, seen);
      mergeResponses(responses, nested);
    }
  }

  return Object.keys(responses).length > 0 ? responses : undefined;
}
