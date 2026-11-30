import path from 'node:path';
import type { AuthRequirement, Endpoint, HttpMethod, MethodMetadata } from '../../types.js';
import type { AuthDetector } from '../shared/auth.js';
import { findFunctionBody, findMatching, parseStringLiteral, resolveExportedLocal } from '../shared/code.js';
import { inferFetchResponses } from '../shared/response.js';
import type { SourceLoader } from '../shared/source.js';
import { detectPagesRouterMethods, skipStatementOrBlock } from './index.js';

const MIDDLEWARE_BASES = ['middleware', 'proxy'] as const;
const MIDDLEWARE_DIRS = ['', 'src'] as const;
const MIDDLEWARE_EXTS = ['ts', 'js', 'mjs'] as const;

const AUTH_GATE_RE = /\b(?:getToken|getSessionCookie|auth\.api\.getSession|getServerSession|clerkMiddleware|withAuth)\b|(?<![\w$.])auth\s*\(\s*\)/;
const DIRECT_RESPONSE_RE = /\breturn\s+(?:new\s+(?:Next)?Response|(?:Next)?Response\s*\.\s*json)\s*\(/;
const PASSTHROUGH_RE = /\b(?:NextResponse\s*\.\s*(?:next|redirect|rewrite)|Response\s*\.\s*redirect)\s*\(/;

function findMiddlewareFunction(code: string): { body: string; offset: number } | null {
  for (const name of ['middleware', 'proxy']) {
    const body = findFunctionBody(code, name);
    if (body) {
      const offset = code.indexOf(body);
      if (offset !== -1) return { body, offset };
    }
  }
  const inlineDefault = /export\s+default\s+(?:async\s+)?function(?:\s+[\w$]+)?\s*\([^)]*\)(?:\s*:\s*[^={]+)?\s*\{/.exec(code);
  if (inlineDefault) {
    const open = inlineDefault.index + inlineDefault[0].length - 1;
    const close = findMatching(code, open);
    if (close !== -1) return { body: code.slice(open + 1, close), offset: open + 1 };
  }
  const exported = resolveExportedLocal(code, 'default');
  if (exported) {
    const body = findFunctionBody(code, exported);
    if (body) {
      const offset = code.indexOf(body);
      if (offset !== -1) return { body, offset };
    }
  }
  return null;
}

function extractMiddlewarePaths(cond: string): string[] {
  if (!/\bpathname\b/.test(cond) || /!\s*(?:[\w$.]*\.)?pathname\b/.test(cond)) return [];
  const paths: string[] = [];
  for (const match of cond.matchAll(/(['"`])(\/[^'"`\s]*)\1/g)) {
    const candidate = parseStringLiteral(match[0]) ?? match[2];
    if (!candidate || candidate === '/' || candidate === '/api' || candidate === '/api/') continue;
    if (candidate.startsWith('/_next') || candidate.includes('*') || candidate.includes('//')) continue;
    if (!paths.includes(candidate)) paths.push(candidate);
  }
  return paths;
}

/**
 * Extrae endpoints HTTP respondidos directamente desde `middleware.*` o `proxy.*`
 * (p. ej. `if (pathname.startsWith('/ping')) return new Response('pong', { status: 200 })`),
 * excluyendo passthroughs (`NextResponse.next`/`redirect`/`rewrite`) y guardas de error (`4xx`/`5xx`).
 */
export async function scanNextMiddlewareEndpoints(
  cwd: string,
  loader: SourceLoader,
  auth: AuthDetector,
): Promise<Endpoint[]> {
  for (const base of MIDDLEWARE_BASES) {
    for (const dir of MIDDLEWARE_DIRS) {
      for (const ext of MIDDLEWARE_EXTS) {
        const relFile = dir ? `${dir}/${base}.${ext}` : `${base}.${ext}`;
        const absFile = path.join(cwd, relFile);
        const code = await loader.load(absFile);
        if (!code) continue;

        const fn = findMiddlewareFunction(code);
        if (!fn) return [];

        const authGateMatch = AUTH_GATE_RE.exec(fn.body);
        const authGatePos = authGateMatch ? authGateMatch.index : -1;
        const middlewareAuth: AuthRequirement | undefined = authGatePos !== -1
          ? { type: 'session', cookie: await auth.middlewareCookie() }
          : undefined;

        const endpoints: Endpoint[] = [];
        for (const match of fn.body.matchAll(/\bif\s*\(/g)) {
          const open = match.index! + match[0].length - 1;
          const close = findMatching(fn.body, open);
          if (close === -1) continue;
          const cond = fn.body.slice(open + 1, close);
          const paths = extractMiddlewarePaths(cond);
          if (paths.length === 0) continue;

          const stmt = skipStatementOrBlock(fn.body, close + 1);
          if (!stmt) continue;
          if (!DIRECT_RESPONSE_RE.test(stmt.body) || PASSTHROUGH_RE.test(stmt.body)) continue;

          const responses = await inferFetchResponses(stmt.body, undefined, absFile, loader);
          if (responses) {
            const codes = Object.keys(responses).map(Number);
            if (codes.length > 0 && !codes.some((status) => status >= 200 && status < 300)) continue;
          }

          const methods: HttpMethod[] = /\.method\b/.test(cond) || /\.method\b/.test(stmt.body)
            ? detectPagesRouterMethods(`${cond}\n${stmt.body}`)
            : ['GET'];

          const afterAuthGate = authGatePos !== -1 && match.index! > authGatePos;
          const methodsMetadata: Endpoint['methodsMetadata'] = {};
          for (const method of methods) {
            const meta: MethodMetadata = {};
            if (afterAuthGate && middlewareAuth) meta.auth = middlewareAuth;
            if (responses) meta.responses = responses;
            if (Object.keys(meta).length > 0) methodsMetadata[method] = meta;
          }

          for (const routePath of paths) {
            endpoints.push({
              path: routePath,
              methods: [...methods],
              fileType: 'rest',
              sourceFile: relFile,
              router: 'app',
              methodsMetadata: Object.keys(methodsMetadata).length > 0 ? methodsMetadata : undefined,
            });
          }
        }
        return endpoints;
      }
    }
  }
  return [];
}
