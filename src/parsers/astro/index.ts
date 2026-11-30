import fg from 'fast-glob';
import path from 'node:path';
import type { Endpoint, HttpMethod, MethodMetadata } from '../../types.js';
import { findFunction, findFunctionBody } from '../shared/code.js';
import { inferHeaders, inferQueryParams } from '../shared/request.js';
import { inferFetchResponses } from '../shared/response.js';
import { SourceLoader } from '../shared/source.js';
import { AuthDetector } from '../shared/auth.js';
import { inferFetchBody } from '../shared/flow.js';
import { applyBody } from '../shared/metadata.js';
import {
  DEFAULT_IGNORE,
  detectPagesRouterMethods,
  isAstroApiRoute,
  localNameForMethod,
  pagesHandlerSliceForMethod,
  routeSegments,
  segmentsToPath,
} from '../next/index.js';

interface AstroScanOptions {
  cwd?: string;
  exclude?: string[];
}

// Astro v2 usaba exports en minúsculas (`get`, `post`, `del`); Astro v3+ usa mayúsculas.
const ASTRO_METHODS: readonly string[] = [
  'GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS', 'ALL', 'DEL',
  'get', 'post', 'put', 'delete', 'patch', 'head', 'options', 'all', 'del',
];
const BODY_METHODS: HttpMethod[] = ['POST', 'PUT', 'PATCH', 'DELETE'];
const ASTRO_IGNORE = [...DEFAULT_IGNORE, '**/.astro/**'];
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$|\.d\.ts$/;

function pathParams(routePath: string): Set<string> {
  return new Set([...routePath.matchAll(/:([\w]+)/g)].map((m) => m[1]));
}

function detectExportedAstroHandlers(code: string): string[] {
  const found: string[] = [];
  const destructured = [...code.matchAll(/export\s+const\s*\{([^}]*)\}\s*=/g)].map((m) => m[1]).join(',');

  for (const symbol of ASTRO_METHODS) {
    const inline = new RegExp(`export\\s+(?:async\\s+)?(?:function\\s*\\*?|const|let|var)\\s+${symbol}\\b`);
    const block = new RegExp(`export\\s*\\{[^}]*\\b${symbol}\\b[^}]*\\}`);
    const fromDestructuring = new RegExp(`\\b${symbol}\\b`).test(destructured);
    if (inline.test(code) || block.test(code) || fromDestructuring) {
      found.push(symbol);
    }
  }
  return found;
}

function normalizeAstroMethod(symbol: string): HttpMethod | 'ALL' {
  const upper = symbol.toUpperCase();
  if (upper === 'ALL') return 'ALL';
  if (upper === 'DEL') return 'DELETE';
  return upper as HttpMethod;
}

/**
 * Escanea endpoints API de Astro (`src/pages/api/**` y otros archivos `src/pages/**`
 * con `APIRoute` o handlers HTTP nombrados sin `export default`).
 */
export async function scanAstroRoutes(options: AstroScanOptions = {}): Promise<Endpoint[]> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const ignore = [...ASTRO_IGNORE, ...(options.exclude ?? [])];
  const loader = new SourceLoader(cwd);
  const auth = new AuthDetector(cwd, loader);
  const endpoints: Endpoint[] = [];

  const pageFiles = await fg(['**/src/pages/**/*.{ts,mts,js,mjs}'], { cwd, ignore });

  for (const file of pageFiles) {
    if (TEST_FILE.test(file)) continue;
    const segments = routeSegments(file, /(?:^|\/)pages\//);
    if (!segments) continue;

    const last = segments[segments.length - 1].replace(/\.[mc]?[jt]s$/, '');
    const routeParts = last === 'index' ? segments.slice(0, -1) : [...segments.slice(0, -1), last];
    const routePath = segmentsToPath(routeParts);
    if (!routePath) continue;

    const absolute = path.join(cwd, file);
    const code = (await loader.load(absolute)) ?? '';
    const exportedHandlers = detectExportedAstroHandlers(code);
    if (exportedHandlers.length === 0) continue;

    // Aislamiento frente a Next.js Pages Router cuando corren todos los adapters sin package.json.
    const hasDefaultExport = /\bexport\s+default\b|\bmodule\.exports\b|export\s*\{[^}]*\bas\s+default\b/.test(code);
    if (!isAstroApiRoute(code) && hasDefaultExport) continue;

    const methods: HttpMethod[] = [];
    const bodyByMethod = new Map<HttpMethod, { body: string; returnType?: string }>();

    for (const symbol of exportedHandlers) {
      const normalized = normalizeAstroMethod(symbol);
      const localName = localNameForMethod(code, symbol as HttpMethod);
      const fn = findFunction(code, localName);
      const rawBody = fn?.body ?? findFunctionBody(code, localName);

      if (normalized === 'ALL') {
        const allMethods = detectPagesRouterMethods(rawBody ?? code);
        for (const method of allMethods) {
          if (!methods.includes(method)) methods.push(method);
          if (rawBody) {
            bodyByMethod.set(method, {
              body: pagesHandlerSliceForMethod(rawBody, method),
              returnType: fn?.returnType,
            });
          }
        }
        continue;
      }

      if (!methods.includes(normalized)) methods.push(normalized);
      if (rawBody) {
        bodyByMethod.set(normalized, { body: rawBody, returnType: fn?.returnType });
      }
    }

    if (methods.length === 0) continue;

    const methodsMetadata: Endpoint['methodsMetadata'] = {};
    for (const method of methods) {
      const entry = bodyByMethod.get(method);
      if (!entry) continue;
      const meta = await inferAstroMetadata(entry.body, method, {
        filePath: absolute,
        loader,
        auth,
        routePath,
        returnType: entry.returnType,
      });
      if (meta) methodsMetadata[method] = meta;
    }

    endpoints.push({
      path: routePath,
      methods,
      fileType: 'rest',
      sourceFile: file,
      router: 'astro',
      methodsMetadata: Object.keys(methodsMetadata).length > 0 ? methodsMetadata : undefined,
    });
  }

  return endpoints.sort((a, b) => a.path.localeCompare(b.path));
}

async function inferAstroMetadata(
  handlerBody: string,
  method: HttpMethod,
  ctx: {
    filePath: string;
    loader: SourceLoader;
    auth: AuthDetector;
    routePath: string;
    returnType?: string;
  },
): Promise<MethodMetadata | undefined> {
  const { filePath, loader } = ctx;
  const routeParams = pathParams(ctx.routePath);
  const meta: MethodMetadata = {};

  const headers = inferHeaders(handlerBody);
  const session = await ctx.auth.sessionRequirement(handlerBody, filePath);
  if (session) {
    meta.auth = session;
  } else if (headers.includes('Authorization')) {
    meta.auth = { type: 'bearer' };
  }
  if (headers.length > 0) meta.headers = headers;

  const query = inferQueryParams(handlerBody).filter((name) => !routeParams.has(name));
  if (query.length > 0) meta.query = query;

  if (BODY_METHODS.includes(method)) {
    const body = await inferFetchBody(handlerBody, { filePath, loader });
    applyBody(meta, body);
  }

  const responses = await inferFetchResponses(handlerBody, ctx.returnType, filePath, loader);
  if (responses) meta.responses = responses;

  return Object.keys(meta).length > 0 ? meta : undefined;
}
