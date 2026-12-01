import fg from 'fast-glob';
import path from 'node:path';
import type { Endpoint, HttpMethod, MethodMetadata } from '../../types.js';
import { findFunction, findFunctionBody, findMatching, parseImports, resolveExportedLocal } from '../shared/code.js';
import { inferHeaders, inferQueryParams } from '../shared/request.js';
import { inferFetchResponses, inferNodeResponses } from '../shared/response.js';
import { SourceLoader } from '../shared/source.js';
import { AuthDetector } from '../shared/auth.js';
import { destructuredRequestAliases, inferFetchBody, inferNodeBody, inferTrackedQueryInfo, type Root } from '../shared/flow.js';
import { applyBody, applyQuerySchema } from '../shared/metadata.js';
import { scanNextMiddlewareEndpoints } from './middleware.js';
import { scanPayloadRoutes } from './payload.js';

interface NextScanOptions {
  cwd?: string;
  exclude?: string[];
}

const STANDARD_METHODS: HttpMethod[] = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'];
const BODY_METHODS: HttpMethod[] = ['POST', 'PUT', 'PATCH', 'DELETE'];
export const DEFAULT_IGNORE = ['**/node_modules/**', '**/.next/**', '**/dist/**', '**/build/**', '**/out/**', '**/routier-exports/**'];

const TEST_FILE = /\.(test|spec)\.[jt]sx?$|\.d\.ts$/;

/**
 * Convierte los segmentos de carpetas de Next.js en una ruta HTTP.
 * Devuelve `null` si la ruta no es pública (carpetas privadas `_x` o rutas interceptadas `(.)x`).
 */
export function segmentsToPath(segments: string[]): string | null {
  const parts: string[] = [];
  for (const segment of segments) {
    if (!segment) continue;
    if (segment.startsWith('_')) return null;
    if (/^\(\.{1,3}\)/.test(segment) || segment.startsWith('(...)')) return null;
    if (/^\(.*\)$/.test(segment)) continue;
    if (segment.startsWith('@')) continue;

    const catchAll = segment.match(/^\[\[?\.\.\.([^\]]+)\]?\]$/);
    if (catchAll) { parts.push(`:${catchAll[1]}`); continue; }
    const dynamic = segment.match(/^\[([^\]]+)\]$/);
    if (dynamic) { parts.push(`:${dynamic[1]}`); continue; }
    parts.push(segment);
  }
  return `/${parts.join('/')}`;
}

/** Ubica el directorio `app/` o `pages/` que define las rutas, anclado a un segmento completo. */
export function routeSegments(file: string, marker: RegExp): string[] | null {
  const normalized = file.replace(/\\/g, '/');
  const match = marker.exec(normalized);
  if (!match) return null;
  return normalized.slice(match.index + match[0].length).split('/');
}

function pathParams(routePath: string): Set<string> {
  return new Set([...routePath.matchAll(/:([\w]+)/g)].map((m) => m[1]));
}

function isGraphQLPath(routePath: string): boolean {
  return routePath === '/graphql' || routePath.endsWith('/graphql');
}

function detectAppRouterMethods(code: string): HttpMethod[] {
  const methods: HttpMethod[] = [];
  const destructured = [...code.matchAll(/export\s+const\s*\{([^}]*)\}\s*=/g)].map((m) => m[1]).join(',');

  for (const method of STANDARD_METHODS) {
    const inline = new RegExp(`export\\s+(?:async\\s+)?(?:function\\s*\\*?|const|let|var)\\s+${method}\\b`);
    const block = new RegExp(`export\\s*\\{[^}]*\\b${method}\\b[^}]*\\}`);
    const fromDestructuring = new RegExp(`\\b${method}\\b`).test(destructured);
    if (inline.test(code) || block.test(code) || fromDestructuring) {
      methods.push(method);
    }
  }
  return methods;
}

/** Resuelve el nombre local de un método exportado (`export { handler as GET }` -> `handler`). */
export function localNameForMethod(code: string, method: HttpMethod): string {
  for (const block of code.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of block[1].split(',')) {
      const [local, exported] = part.trim().split(/\s+as\s+/).map((s) => s.trim());
      if ((exported ?? local) === method) return local;
    }
  }
  return method;
}

export function detectPagesRouterMethods(code: string): HttpMethod[] {
  const methods: HttpMethod[] = [];
  const hasDestructuredMethod = /(?:\{\s*[^}]*\bmethod\b[^}]*\}\s*=\s*[\w$.]*|\bmethod\s*=\s*[\w$.]*\.method)/.test(code);
  for (const method of STANDARD_METHODS) {
    const patterns = [
      new RegExp(`\\.method\\s*={2,3}\\s*['"\`]${method}['"\`]`),
      new RegExp(`['"\`]${method}['"\`]\\s*={2,3}\\s*[\\w$.]*\\.method\\b`),
      new RegExp(`case\\s+['"\`]${method}['"\`]\\s*:`),
      ...(hasDestructuredMethod
        ? [
            new RegExp(`\\bmethod\\s*={2,3}\\s*['"\`]${method}['"\`]`),
            new RegExp(`['"\`]${method}['"\`]\\s*={2,3}\\s*method\\b`),
          ]
        : []),
    ];
    if (patterns.some((pattern) => pattern.test(code))) {
      methods.push(method);
    }
  }
  if (methods.length === 0) {
    // Guardas negativas para método único (`if (req.method !== 'GET') return res.status(405)...`).
    const guardRe = /(?:\.method|\bmethod)\s*!==?\s*['"`]([A-Z]+)['"`]|['"`]([A-Z]+)['"`]\s*!==?\s*(?:[\w$.]*\.method|\bmethod)\b/g;
    for (const match of code.matchAll(guardRe)) {
      const candidate = (match[1] ?? match[2]) as HttpMethod;
      if (candidate && STANDARD_METHODS.includes(candidate) && !methods.includes(candidate)) {
        methods.push(candidate);
      }
    }
  }
  if (methods.length === 0) {
    // Handlers exportados con nombre de verbo HTTP (`export default async function POST(...)`).
    const namedDefault = /export\s+default\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/.exec(code);
    if (namedDefault) methods.push(namedDefault[1] as HttpMethod);
  }
  return methods.length > 0 ? methods : ['GET', 'POST'];
}

/** Descarta endpoints de Astro (`APIRoute` o exports HTTP nombrados sin `export default` / `module.exports`). */
export function isAstroApiRoute(code: string): boolean {
  if (/\bfrom\s+['"]astro(?:\/[^'"]*)?['"]|\brequire\s*\(\s*['"]astro(?:\/[^'"]*)?['"]\s*\)|\bAPIRoute\b/.test(code)) {
    return true;
  }
  const hasNamedExports = detectAppRouterMethods(code).length > 0;
  const hasDefaultExport = /\bexport\s+default\b|\bmodule\.exports\b|export\s*\{[^}]*\bas\s+default\b/.test(code);
  return hasNamedExports && !hasDefaultExport;
}

export function skipStatementOrBlock(code: string, start: number): { body: string; end: number } | null {
  let i = start;
  while (i < code.length && /\s/.test(code[i])) i++;
  if (code[i] === '{') {
    const close = findMatching(code, i);
    if (close === -1) return null;
    return { body: code.slice(i, close + 1), end: close + 1 };
  }
  // Sentencia simple sin llaves hasta `;` o fin de línea (p. ej. `if (req.method === 'GET') return res.end();`).
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let parenDepth = 0;
  for (let j = i; j < code.length; j++) {
    const ch = code[j];
    const prev = code[j - 1];
    if (inSingle) { if (ch === '\'' && prev !== '\\') inSingle = false; continue; }
    if (inDouble) { if (ch === '"' && prev !== '\\') inDouble = false; continue; }
    if (inTemplate) { if (ch === '`' && prev !== '\\') inTemplate = false; continue; }
    if (ch === '\'') { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '`') { inTemplate = true; continue; }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (parenDepth === 0 && (ch === ';' || ch === '\n')) {
      return { body: code.slice(i, j + 1), end: j + 1 };
    }
  }
  return { body: code.slice(i), end: code.length };
}

function methodFromCondition(cond: string, allowBareMethod = false): HttpMethod | null {
  const m1 = /^\s*[\w$.]*\.method\s*={2,3}\s*['"`]([A-Z]+)['"`]\s*$/.exec(cond);
  if (m1 && STANDARD_METHODS.includes(m1[1] as HttpMethod)) return m1[1] as HttpMethod;
  const m2 = /^\s*['"`]([A-Z]+)['"`]\s*={2,3}\s*[\w$.]*\.method\s*$/.exec(cond);
  if (m2 && STANDARD_METHODS.includes(m2[1] as HttpMethod)) return m2[1] as HttpMethod;
  if (allowBareMethod) {
    const b1 = /^\s*method\s*={2,3}\s*['"`]([A-Z]+)['"`]\s*$/.exec(cond);
    if (b1 && STANDARD_METHODS.includes(b1[1] as HttpMethod)) return b1[1] as HttpMethod;
    const b2 = /^\s*['"`]([A-Z]+)['"`]\s*={2,3}\s*method\s*$/.exec(cond);
    if (b2 && STANDARD_METHODS.includes(b2[1] as HttpMethod)) return b2[1] as HttpMethod;
  }
  return null;
}

function sliceSwitchMethodBranches(code: string, target: HttpMethod): string {
  const switchRe = /\bswitch\s*\(\s*(?:[\w$.]*\.method|method)\s*\)\s*\{/g;
  let out = '';
  let cursor = 0;
  for (const match of code.matchAll(switchRe)) {
    const idx = match.index!;
    if (idx < cursor) continue;
    const open = idx + match[0].length - 1;
    const close = findMatching(code, open);
    if (close === -1) continue;

    out += code.slice(cursor, idx);
    const body = code.slice(open + 1, close);
    // Buscar `case 'X':` / `default:` a profundidad de llaves 0 dentro del switch.
    const labels: { pos: number; end: number; method: HttpMethod | 'DEFAULT' }[] = [];
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let inTemplate = false;
    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      const prev = body[i - 1];
      if (inSingle) { if (ch === '\'' && prev !== '\\') inSingle = false; continue; }
      if (inDouble) { if (ch === '"' && prev !== '\\') inDouble = false; continue; }
      if (inTemplate) { if (ch === '`' && prev !== '\\') inTemplate = false; continue; }
      if (ch === '\'') { inSingle = true; continue; }
      if (ch === '"') { inDouble = true; continue; }
      if (ch === '`') { inTemplate = true; continue; }
      if (ch === '{') { depth++; continue; }
      if (ch === '}') { depth = Math.max(0, depth - 1); continue; }
      if (depth === 0) {
        const caseMatch = /^(?:case\s+['"`]([A-Z]+)['"`]\s*:|default\s*:)/.exec(body.slice(i));
        if (caseMatch && (i === 0 || /[\s{};]/.test(body[i - 1]))) {
          labels.push({
            pos: i,
            end: i + caseMatch[0].length,
            method: caseMatch[1] ? (caseMatch[1] as HttpMethod) : 'DEFAULT',
          });
          i += caseMatch[0].length - 1;
        }
      }
    }

    if (labels.length === 0) {
      out += code.slice(idx, close + 1);
      cursor = close + 1;
      continue;
    }

    // Agrupar fallthrough (`case 'PUT': case 'PATCH': { ... }`) y extraer solo las ramas del método objetivo.
    let kept = '';
    for (let k = 0; k < labels.length; k++) {
      const groupMethods: (HttpMethod | 'DEFAULT')[] = [labels[k].method];
      let bodyStart = labels[k].end;
      while (k + 1 < labels.length && body.slice(bodyStart, labels[k + 1].pos).trim() === '') {
        k++;
        groupMethods.push(labels[k].method);
        bodyStart = labels[k].end;
      }
      const nextPos = k + 1 < labels.length ? labels[k + 1].pos : body.length;
      if (groupMethods.includes(target)) {
        kept += body.slice(bodyStart, nextPos);
      }
    }
    out += kept;
    cursor = close + 1;
  }
  out += code.slice(cursor);
  return out;
}

/**
 * Recorta un handler de Pages Router al método HTTP consultado para evitar que `query`, `body`
 * o `responses` de un método (`GET`) contaminen a otro (`POST`/`DELETE`) dentro del mismo archivo.
 */
export function pagesHandlerSliceForMethod(code: string, target: HttpMethod): string {
  const allowBareMethod = /(?:\{\s*[^}]*\bmethod\b[^}]*\}\s*=\s*[\w$.]*|\bmethod\s*=\s*[\w$.]*\.method)/.test(code);
  const afterSwitch = sliceSwitchMethodBranches(code, target);
  const ifRe = /\bif\s*\(/g;
  let out = '';
  let cursor = 0;

  for (const match of afterSwitch.matchAll(ifRe)) {
    const idx = match.index!;
    if (idx < cursor) continue;
    // Evitar tomar el `if` de un `else if` suelto que ya se procesó en la cadena anterior.
    const prefix = afterSwitch.slice(cursor, idx);
    if (/\belse\s*$/.test(prefix)) continue;

    const open = idx + match[0].length - 1;
    const close = findMatching(afterSwitch, open);
    if (close === -1) continue;
    const firstMethod = methodFromCondition(afterSwitch.slice(open + 1, close), allowBareMethod);
    if (!firstMethod) continue;

    const firstStmt = skipStatementOrBlock(afterSwitch, close + 1);
    if (!firstStmt) continue;

    const branches: { method: HttpMethod | 'ELSE' | null; body: string }[] = [
      { method: firstMethod, body: firstStmt.body },
    ];
    let chainEnd = firstStmt.end;
    let hasMethodBranch = true;

    while (true) {
      const rest = afterSwitch.slice(chainEnd);
      const elseIf = /^\s*else\s+if\s*\(/.exec(rest);
      if (elseIf) {
        const nextOpen = chainEnd + elseIf[0].length - 1;
        const nextClose = findMatching(afterSwitch, nextOpen);
        if (nextClose === -1) break;
        const condMethod = methodFromCondition(afterSwitch.slice(nextOpen + 1, nextClose), allowBareMethod);
        const nextStmt = skipStatementOrBlock(afterSwitch, nextClose + 1);
        if (!nextStmt) break;
        if (!condMethod) hasMethodBranch = false;
        branches.push({ method: condMethod, body: nextStmt.body });
        chainEnd = nextStmt.end;
        continue;
      }
      const elseOnly = /^\s*else\b/.exec(rest);
      if (elseOnly) {
        const nextStmt = skipStatementOrBlock(afterSwitch, chainEnd + elseOnly[0].length);
        if (!nextStmt) break;
        branches.push({ method: 'ELSE', body: nextStmt.body });
        chainEnd = nextStmt.end;
      }
      break;
    }

    if (!hasMethodBranch) continue;

    out += prefix;
    const matching = branches.filter((b) => b.method === target);
    if (matching.length > 0) {
      out += matching.map((b) => b.body).join('\n');
    } else {
      const elseBranch = branches.find((b) => b.method === 'ELSE');
      if (elseBranch) out += elseBranch.body;
    }
    cursor = chainEnd;
  }

  out += afterSwitch.slice(cursor);
  return out;
}

interface InferContext {
  filePath: string;
  loader: SourceLoader;
  auth: AuthDetector;
  routePath: string;
  router: 'app' | 'pages';
  returnType?: string;
}

async function inferMetadata(handlerBody: string, method: HttpMethod, ctx: InferContext): Promise<MethodMetadata | undefined> {
  const { filePath, loader } = ctx;
  const routeParams = pathParams(ctx.routePath);
  const meta: MethodMetadata = {};

  const headers = inferHeaders(handlerBody);
  const session = await ctx.auth.sessionRequirement(handlerBody, filePath);
  const middleware = await ctx.auth.nextMiddleware();
  if (session) {
    meta.auth = session;
  } else if (middleware?.(ctx.routePath)) {
    meta.auth = { type: 'session', cookie: await ctx.auth.middlewareCookie() };
  } else if (headers.includes('Authorization')) {
    meta.auth = { type: 'bearer' };
  }
  if (headers.length > 0) meta.headers = headers;

  const query = inferQueryParams(handlerBody).filter((name) => !routeParams.has(name));
  if (query.length > 0) meta.query = query;

  const flowCtx = { filePath, loader };
  if (ctx.router === 'app') {
    const fromEntries = [...handlerBody.matchAll(/Object\s*\.\s*fromEntries\s*\([^)]*searchParams[^)]*\)/g)];
    if (fromEntries.length > 0) {
      const queryRoots: Root[] = fromEntries.map((m) => ({ expr: m[0], path: [] }));
      const tracked = await inferTrackedQueryInfo(handlerBody, queryRoots, flowCtx);
      if (tracked.source === 'schema' || tracked.source === 'type') {
        applyQuerySchema(meta, tracked.schema);
      } else if (tracked.fields.length > 0) {
        meta.query = [...new Set([...(meta.query ?? []), ...tracked.fields])].filter((name) => !routeParams.has(name));
      }
    }
  } else {
    const pageQueryRoots: Root[] = [
      { expr: 'req.query', path: [] },
      { expr: 'request.query', path: [] },
      ...destructuredRequestAliases(handlerBody, ['req', 'request'], 'query').map((expr) => ({ expr, path: [] })),
    ];
    const tracked = await inferTrackedQueryInfo(handlerBody, pageQueryRoots, flowCtx);
    if (tracked.source === 'schema' || tracked.source === 'type') {
      applyQuerySchema(meta, tracked.schema);
    } else if (tracked.fields.length > 0) {
      meta.query = [...new Set([...(meta.query ?? []), ...tracked.fields])].filter((name) => !routeParams.has(name));
    }
  }

  if (BODY_METHODS.includes(method)) {
    const body = ctx.router === 'app'
      ? await inferFetchBody(handlerBody, flowCtx)
      : await inferNodeBody(handlerBody, ['req', 'request'], flowCtx);
    applyBody(meta, body);
  }

  const responses = ctx.router === 'app'
    ? await inferFetchResponses(handlerBody, ctx.returnType, filePath, loader)
    : await inferNodeResponses(handlerBody, [], ctx.returnType, filePath, loader);
  if (responses) meta.responses = responses;

  return Object.keys(meta).length > 0 ? meta : undefined;
}

function defaultPagesHandlerBody(code: string): { body: string; wrapperPrefix?: string } | null {
  const inlineFn = /export\s+default\s+(?:async\s+)?function(?:\s+[\w$]+)?\s*\([^)]*\)(?:\s*:\s*[^={]+)?\s*\{/.exec(code);
  if (inlineFn) {
    const open = inlineFn.index + inlineFn[0].length - 1;
    const close = findMatching(code, open);
    if (close !== -1) return { body: code.slice(open + 1, close) };
  }
  const exportedLocal = resolveExportedLocal(code, 'default');
  if (exportedLocal) {
    const body = findFunctionBody(code, exportedLocal);
    if (body) return { body };
  }
  const wrapped = /export\s+default\s+([\w$]+)\s*\(\s*([\w$]+)\s*\)/.exec(code);
  if (wrapped) {
    const body = findFunctionBody(code, wrapped[2]);
    if (body) return { body, wrapperPrefix: `${wrapped[1]}(${wrapped[2]})` };
  }
  return null;
}

function expandCalledLocalHelpers(code: string, entryBody: string, depth = 0, seen = new Set<string>()): string {
  if (depth > 2) return entryBody;
  let out = entryBody;
  for (const match of entryBody.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
    const name = match[1];
    if (seen.has(name)) continue;
    seen.add(name);
    const helperBody = findFunctionBody(code, name);
    if (!helperBody) continue;
    out += '\n' + expandCalledLocalHelpers(code, helperBody, depth + 1, seen);
  }
  return out;
}

/** Aísla el handler por defecto y solo las funciones auxiliares invocadas en la rama del método objetivo. */
function isolatePagesHandlerForMethod(code: string, target: HttpMethod): string {
  const entry = defaultPagesHandlerBody(code);
  if (!entry) return pagesHandlerSliceForMethod(code, target);
  const sliced = pagesHandlerSliceForMethod(entry.body, target);
  const expanded = expandCalledLocalHelpers(code, sliced);
  return entry.wrapperPrefix ? `${entry.wrapperPrefix}\n${expanded}` : expanded;
}

/** Resuelve proxies finos de Pages Router (`return otherHandler(req, res)`) en 1 salto hacia el módulo real. */
async function resolveDelegatedPagesTarget(
  code: string,
  fileAbs: string,
  loader: SourceLoader,
): Promise<{ filePath: string; code: string }> {
  if (/\.method\b|\bcase\s+['"`][A-Z]+['"`]\s*:/.test(code)) return { filePath: fileAbs, code };
  const entry = defaultPagesHandlerBody(code);
  if (!entry) return { filePath: fileAbs, code };
  const delegate = /^\s*return\s+(?:await\s+)?([\w$]+)\s*\(\s*[\w$]+(?:\s+as\s+[^,]+)?\s*,\s*[\w$]+(?:\s+as\s+[^)]+)?\s*\)\s*;?\s*$/.exec(entry.body);
  if (!delegate) return { filePath: fileAbs, code };
  const binding = parseImports(code).get(delegate[1]);
  if (!binding) return { filePath: fileAbs, code };
  const target = loader.resolve(fileAbs, binding.specifier);
  const targetCode = target ? await loader.load(target) : null;
  return target && targetCode ? { filePath: target, code: targetCode } : { filePath: fileAbs, code };
}

function mergeSyntheticEndpoints(endpoints: Endpoint[], syntheticList: Endpoint[]) {
  if (syntheticList.length === 0) return;
  const byPath = new Map(endpoints.map((endpoint) => [endpoint.path, endpoint]));
  for (const synthetic of syntheticList) {
    const existing = byPath.get(synthetic.path);
    if (!existing) {
      byPath.set(synthetic.path, synthetic);
      endpoints.push(synthetic);
      continue;
    }
    for (const method of synthetic.methods) {
      if (existing.methods.includes(method)) continue;
      existing.methods.push(method);
      const synMeta = synthetic.methodsMetadata?.[method];
      if (synMeta) {
        existing.methodsMetadata ??= {};
        existing.methodsMetadata[method] = synMeta;
      }
    }
  }
}

export async function scanNextRoutes(options: NextScanOptions = {}): Promise<Endpoint[]> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const ignore = [...DEFAULT_IGNORE, ...(options.exclude ?? [])];
  const loader = new SourceLoader(cwd);
  const auth = new AuthDetector(cwd, loader);
  const endpoints: Endpoint[] = [];

  const appRouterFiles = await fg(['**/app/**/route.{ts,js,tsx,jsx,mjs}'], { cwd, ignore });
  for (const file of appRouterFiles) {
    const segments = routeSegments(file, /(?:^|\/)app\//);
    if (!segments) continue;
    const routePath = segmentsToPath(segments.slice(0, -1));
    if (!routePath) continue;

    const absolute = path.join(cwd, file);
    const code = (await loader.load(absolute)) ?? '';
    const isGraphQL = isGraphQLPath(routePath);
    const detected = detectAppRouterMethods(code);
    // GraphQL: se respetan los métodos exportados (GET/POST/OPTIONS), asegurando POST.
    const methods: HttpMethod[] = isGraphQL
      ? [...new Set<HttpMethod>(['POST', ...detected])]
      : detected.length > 0 ? detected : ['GET'];

    const methodsMetadata: Endpoint['methodsMetadata'] = {};
    if (isGraphQL) {
      // La autenticación de GraphQL suele resolverse al construir el contexto del servidor.
      const session = await auth.sessionRequirement(code, absolute);
      if (session) methodsMetadata.POST = { auth: session };
    } else {
      for (const method of methods) {
        const localName = localNameForMethod(code, method);
        const fn = findFunction(code, localName);
        const body = fn?.body ?? findFunctionBody(code, localName);
        if (!body) continue;
        const meta = await inferMetadata(body, method, { filePath: absolute, loader, auth, routePath, router: 'app', returnType: fn?.returnType });
        if (meta) methodsMetadata[method] = meta;
      }
    }

    endpoints.push({
      path: routePath,
      methods,
      fileType: isGraphQL ? 'graphql' : 'rest',
      sourceFile: file,
      router: 'app',
      methodsMetadata: Object.keys(methodsMetadata).length > 0 ? methodsMetadata : undefined,
    });
  }

  const pagesRouterFiles = await fg(['**/pages/api/**/*.{ts,js,tsx,jsx,mjs}'], { cwd, ignore });
  for (const file of pagesRouterFiles) {
    if (TEST_FILE.test(file)) continue;
    const segments = routeSegments(file, /(?:^|\/)pages\//);
    if (!segments) continue;

    const last = segments[segments.length - 1].replace(/\.[mc]?[jt]sx?$/, '');
    const routeParts = last === 'index' ? segments.slice(0, -1) : [...segments.slice(0, -1), last];
    const routePath = segmentsToPath(routeParts);
    if (!routePath) continue;

    const absolute = path.join(cwd, file);
    const code = (await loader.load(absolute)) ?? '';
    if (isAstroApiRoute(code)) continue;
    const isGraphQL = isGraphQLPath(routePath);
    const resolvedTarget = isGraphQL ? { filePath: absolute, code } : await resolveDelegatedPagesTarget(code, absolute, loader);
    const methods: HttpMethod[] = isGraphQL ? ['POST'] : detectPagesRouterMethods(resolvedTarget.code);

    // Pages Router expone un único handler: se recorta por método para aislar ramas `if`/`switch` sobre `req.method`.
    const methodsMetadata: Endpoint['methodsMetadata'] = {};
    if (!isGraphQL) {
      for (const method of methods) {
        const sliced = isolatePagesHandlerForMethod(resolvedTarget.code, method);
        const meta = await inferMetadata(sliced, method, { filePath: resolvedTarget.filePath, loader, auth, routePath, router: 'pages' });
        if (meta) methodsMetadata[method] = meta;
      }
    }

    endpoints.push({
      path: routePath,
      methods,
      fileType: isGraphQL ? 'graphql' : 'rest',
      sourceFile: file,
      router: 'pages',
      methodsMetadata: Object.keys(methodsMetadata).length > 0 ? methodsMetadata : undefined,
    });
  }

  // Mezclar endpoints directos de `middleware.*`/`proxy.*` y rutas de Payload CMS sin sobrescribir handlers explícitos.
  mergeSyntheticEndpoints(endpoints, await scanNextMiddlewareEndpoints(cwd, loader, auth));
  mergeSyntheticEndpoints(endpoints, await scanPayloadRoutes(cwd, loader));

  return endpoints.sort((a, b) => a.path.localeCompare(b.path));
}
