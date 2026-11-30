import { readFile } from 'node:fs/promises';
import fg from 'fast-glob';
import path from 'node:path';
import type { AuthRequirement } from '../../types.js';
import { findFunction, findMatching, objectLiteralProps, parseImports, parseStringLiteral, resolveExportedLocal, splitTopLevel } from './code.js';
import type { SourceLoader } from './source.js';

/**
 * Detección de autenticación por sesión (cookie) y por token, incluyendo helpers
 * importados que llaman a la librería de sesión y el middleware/proxy de Next.js.
 */

type SessionLibrary = 'next-auth' | 'better-auth' | 'clerk' | 'supabase' | 'lucia' | 'iron-session' | 'node-session' | 'payload';

const SESSION_PATTERNS: [RegExp, SessionLibrary][] = [
  [/\bauth\s*\.\s*api\s*\.\s*getSession\s*\(/, 'better-auth'],
  [/\bgetSessionCookie\s*\(/, 'better-auth'],
  [/\bgetServerSession\s*\(/, 'next-auth'],
  [/\bcurrentUser\s*\(\s*\)/, 'clerk'],
  [/\bsupabase\s*\.\s*auth\s*\.\s*(?:getUser|getSession)\s*\(/, 'supabase'],
  [/\bvalidateRequest\s*\(\s*\)/, 'lucia'],
  [/\bgetIronSession\s*\(/, 'iron-session'],
  [/\bpayload\s*\.\s*auth\s*\(/, 'payload'],
  // Solo cuando se verifica la sesión (no cuando se asigna, como en un login).
  [/(?:!\s*|if\s*\(\s*)(?:req|request)\s*\.\s*session\b|(?:req|request)\s*\.\s*session\s*\??\.\s*(?:user|userId|passport)\b(?!\s*=[^=])\s*(?:\)|&&|\|\||===|!==|\?\?)/, 'node-session'],
];

/** `auth()` de next-auth v5 o Clerk: solo cuenta si `auth` es un import, no una variable cualquiera. */
const AUTH_CALL = /(?<![\w$.])auth\s*\(\s*\)/;

const COOKIE_BY_LIBRARY: Record<SessionLibrary, string> = {
  'next-auth': 'authjs.session-token',
  'better-auth': 'better-auth.session_token',
  clerk: '__session',
  supabase: 'sb-access-token',
  lucia: 'auth_session',
  'iron-session': 'session',
  'node-session': 'connect.sid',
  payload: 'payload-token',
};

async function readDeps(cwd: string): Promise<Record<string, string>> {
  try {
    const pkg = JSON.parse(await readFile(path.join(cwd, 'package.json'), 'utf-8'));
    return { ...pkg.dependencies, ...pkg.devDependencies };
  } catch {
    return {};
  }
}

export class AuthDetector {
  private deps: Promise<Record<string, string>>;
  private cache = new Map<string, Promise<SessionLibrary | null>>();
  /** Claves en resolución: una llamada recursiva (A -> B -> A) no debe esperar su propia promesa. */
  private inProgress = new Set<string>();

  private memo(key: string, compute: () => Promise<SessionLibrary | null>): Promise<SessionLibrary | null> {
    if (this.inProgress.has(key)) return Promise.resolve(null);
    let pending = this.cache.get(key);
    if (!pending) {
      this.inProgress.add(key);
      pending = compute().finally(() => this.inProgress.delete(key));
      this.cache.set(key, pending);
    }
    return pending;
  }

  constructor(private cwd: string, private loader: SourceLoader) {
    this.deps = readDeps(cwd);
  }

  /** Nombre de la cookie de sesión según la librería y su versión. */
  async cookieFor(library: SessionLibrary): Promise<string> {
    const deps = await this.deps;
    if (library === 'next-auth') {
      const version = deps['next-auth'] ?? '';
      return /(^|[^\d])4\./.test(version) ? 'next-auth.session-token' : 'authjs.session-token';
    }
    if (library === 'node-session') {
      const configured = await this.configuredSessionCookie();
      if (configured) return configured;
      if (deps['@fastify/session'] || deps['@fastify/secure-session']) return 'sessionId';
      return 'connect.sid';
    }
    return COOKIE_BY_LIBRARY[library];
  }

  private configuredCookie?: Promise<string | null>;

  /**
   * Nombre de cookie configurado al registrar la sesión: `cookieName: 'sid'` (@fastify/session)
   * o `name: 'sid'` (express-session). Si viene de una variable de entorno, se busca su valor
   * de ejemplo en `.env.example` (nunca en `.env`).
   */
  private configuredSessionCookie(): Promise<string | null> {
    this.configuredCookie ??= (async () => {
      const files = await fg(['**/*.{ts,js,mjs,cjs}'], { cwd: this.cwd, ignore: ['**/node_modules/**', '**/dist/**', '**/.next/**'] });
      for (const file of files) {
        const code = await this.loader.load(path.join(this.cwd, file));
        if (!code || !/(fastifySession|@fastify\/session|express-session|session\s*\()/.test(code)) continue;
        const option = /(?:cookieName|\bname)\s*:\s*([^,}\n]+)/.exec(code.slice(code.search(/fastifySession|session\s*\(/)));
        if (!option) continue;
        const value = option[1].trim();
        const literal = parseStringLiteral(value);
        if (literal) return literal;
        const envName = /([A-Z][A-Z0-9_]+)\s*$/.exec(value)?.[1];
        if (envName) return this.exampleEnvValue(envName);
      }
      return null;
    })();
    return this.configuredCookie;
  }

  private async exampleEnvValue(name: string): Promise<string | null> {
    for (const file of ['.env.example', '.env.sample', '.env.template', '.env.dist']) {
      try {
        const content = await readFile(path.join(this.cwd, file), 'utf-8');
        const match = new RegExp(`^${name}\\s*=\\s*["']?([^"'\\s#]+)`, 'm').exec(content);
        if (match) return match[1];
      } catch {
        // archivo inexistente
      }
    }
    return null;
  }

  /** Librería de sesión usada directamente en `code` (sin seguir llamadas). */
  private directLibrary(code: string, imports: ReturnType<typeof parseImports>): SessionLibrary | null {
    for (const [pattern, library] of SESSION_PATTERNS) {
      if (pattern.test(code)) return library;
    }
    if (/\bgetToken\s*\(\s*\{\s*req/.test(code)) {
      const tokenDecl = /(?:const|let|var)\s+([\w$]+)\s*=\s*await\s+getToken\s*\(/.exec(code);
      if (tokenDecl) {
        const name = tokenDecl[1].replace(/\$/g, '\\$');
        const hasNegativeGuard = new RegExp(`!\\s*${name}\\b|\\b${name}\\s*={2,3}\\s*(?:null|undefined)\\b|\\b40[13]\\b|unauthorized`, 'i').test(code);
        const hasPositiveRedirect = new RegExp(`if\\s*\\([^)]*\\b${name}\\b[^)]*\\)[\\s\\S]{0,160}\\bredirect\\b`).test(code);
        // En rutas como `/api/auth/guest`, `if (token) redirect(...)` deja pasar a usuarios sin sesión.
        if (!(!hasNegativeGuard && hasPositiveRedirect)) return 'next-auth';
      } else {
        return 'next-auth';
      }
    }
    // Supabase SSR / client.auth.getUser(): `createServerClient` de `@supabase/ssr` o `*.auth.getUser()`.
    if ([...imports.values()].some((imp) => imp.specifier.startsWith('@supabase/')) && /\b(?:createServerClient|\.auth\.(?:getUser|getSession))\s*\(/.test(code)) {
      return 'supabase';
    }
    // Guard de express-session sobre cualquier propiedad (`req.session?.accountId` + `401`).
    if (/\b(?:req|request)\s*\.\s*session\s*\??\.\s*[\w$]+(?![\w$])(?!\s*(?:=[^=]|\(|\?\.\s*\())/.test(code) && /\b401\b/.test(code)) {
      return 'node-session';
    }
    if (AUTH_CALL.test(code)) {
      const binding = imports.get('auth');
      if (binding) return binding.specifier.startsWith('@clerk') ? 'clerk' : 'next-auth';
      // `const { auth } = NextAuth(config)` en el mismo archivo
      if (/\{\s*[^}]*\bauth\b[^}]*\}\s*=\s*NextAuth\s*\(/.test(code)) return 'next-auth';
    }
    return null;
  }

  private cookieJwtStrategies?: Promise<Map<string, string>>;

  private extractCookieFromExtractor(expr: string, code: string, depth = 0): string | null {
    if (depth > 3) return null;
    const trimmed = expr.trim();
    const directProp = /\b(?:cookies|signedCookies)\s*\??\.\s*([\w$]+)|\b(?:cookies|signedCookies)\s*\??\.\s*\[\s*['"`]([\w.-]+)['"`]\s*\]|\b(?:cookies|signedCookies)\s*\[\s*['"`]([\w.-]+)['"`]\s*\]/.exec(trimmed);
    if (directProp) return directProp[1] ?? directProp[2] ?? directProp[3];

    const fromExtractors = /ExtractJwt\s*\.\s*fromExtractors\s*\(\s*\[([\s\S]*?)\]\s*\)/.exec(trimmed);
    if (fromExtractors) {
      for (const item of splitTopLevel(fromExtractors[1])) {
        const cookie = this.extractCookieFromExtractor(item, code, depth + 1);
        if (cookie) return cookie;
      }
    }

    if (/^[\w$]+$/.test(trimmed)) {
      const fn = findFunction(code, trimmed);
      if (fn) {
        const fromFn = this.extractCookieFromExtractor(fn.body, code, depth + 1);
        if (fromFn) return fromFn;
      }
      if (/\bcookies\b|\bsignedCookies\b/.test(fn?.body ?? '')) return 'jwt';
    }
    return null;
  }

  /** Escanea estrategias Passport JWT que leen el token desde cookies en lugar del header Bearer. */
  private passportCookieStrategies(): Promise<Map<string, string>> {
    this.cookieJwtStrategies ??= (async () => {
      const strategies = new Map<string, string>();
      const files = await fg(['**/*.{ts,js,mjs,cjs}'], {
        cwd: this.cwd,
        ignore: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/build/**', '**/out/**'],
      });
      for (const file of files) {
        const code = await this.loader.load(path.join(this.cwd, file));
        if (!code || !/passport\s*\.\s*use\s*\(/.test(code) || !/(?:JwtStrategy|passport-jwt)/.test(code)) continue;
        for (const match of code.matchAll(/\bpassport\s*\.\s*use\s*\(/g)) {
          const open = match.index! + match[0].length - 1;
          const close = findMatching(code, open);
          if (close === -1) continue;
          const args = splitTopLevel(code.slice(open + 1, close));
          const explicitName = args.length >= 2 ? parseStringLiteral(args[0]) : null;
          const strategyName = explicitName ?? 'jwt';
          const strategyExpr = explicitName ? args[1] : args[0];
          if (!strategyExpr) continue;
          const stratOpen = strategyExpr.indexOf('(');
          const stratClose = stratOpen === -1 ? -1 : findMatching(strategyExpr, stratOpen);
          if (stratOpen === -1 || stratClose === -1) continue;
          const stratArgs = splitTopLevel(strategyExpr.slice(stratOpen + 1, stratClose));
          const opts = stratArgs[0]?.trim() ?? '';
          if (!opts.startsWith('{')) continue;
          const extractor = objectLiteralProps(opts).get('jwtFromRequest');
          if (!extractor) continue;
          const cookie = this.extractCookieFromExtractor(extractor, code);
          if (cookie) strategies.set(strategyName, cookie);
        }
      }
      return strategies;
    })();
    return this.cookieJwtStrategies;
  }

  /** Detecta auth por cookie en middlewares de Express (`express-session` o Passport cookie-JWT, con wrapper de 1 nivel). */
  async cookieAuthFromMiddleware(expression: string, filePath: string): Promise<AuthRequirement | undefined> {
    const text = expression.trim();
    if (!text) return undefined;
    const strategies = await this.passportCookieStrategies();

    const checkPassportCall = (code: string): AuthRequirement | undefined => {
      for (const match of code.matchAll(/\bpassport\s*\.\s*authenticate\s*\(\s*(['"`])([^'"`]+)\1/g)) {
        const cookie = strategies.get(match[2]);
        if (cookie) return { type: 'session', cookie };
      }
      return undefined;
    };

    const directPassport = checkPassportCall(text);
    if (directPassport) return directPassport;

    const call = /^([\w$]+)\s*\(([\s\S]*)\)$/.exec(text);
    const plain = /^([\w$]+)$/.exec(text);
    const fnName = call?.[1] ?? plain?.[1];
    if (!fnName) return undefined;

    const code = (await this.loader.load(filePath)) ?? '';
    let targetFile = filePath;
    let fn = findFunction(code, fnName);
    if (!fn) {
      const binding = parseImports(code).get(fnName);
      if (binding) {
        const resolved = this.loader.resolve(filePath, binding.specifier);
        const resolvedCode = resolved ? await this.loader.load(resolved) : null;
        if (resolved && resolvedCode) {
          targetFile = resolved;
          const exported = binding.imported === 'default'
            ? resolveExportedLocal(resolvedCode, 'default') ?? fnName
            : resolveExportedLocal(resolvedCode, binding.imported) ?? binding.imported;
          fn = findFunction(resolvedCode, exported);
        }
      }
    }
    if (!fn) return undefined;

    let body = fn.body;
    if (call) {
      const callArgs = splitTopLevel(call[2]);
      fn.params.forEach((param, idx) => {
        const rawArg = callArgs[idx]?.trim();
        const argVal = rawArg && rawArg !== 'undefined' ? rawArg : param.defaultValue;
        if (param.name && argVal && (/^['"`]/.test(argVal) || /^[\w$.]+$/.test(argVal))) {
          body = body.replace(new RegExp(`\\b${param.name.replace(/\$/g, '\\$')}\\b`, 'g'), () => argVal);
        }
      });
    }

    return checkPassportCall(body) ?? await this.sessionRequirement(body, targetFile);
  }

  /**
   * Busca uso de sesión en el cuerpo de un handler, siguiendo funciones importadas del propio
   * proyecto (p. ej. `getTenantIdOrFail()` que llama a `auth()`) hasta dos niveles.
   */
  async sessionLibrary(code: string, filePath: string, depth = 0): Promise<SessionLibrary | null> {
    const fileCode = (await this.loader.load(filePath)) ?? '';
    const imports = parseImports(fileCode);
    const direct = this.directLibrary(code, imports);
    if (direct || depth >= 2) return direct;

    for (const match of code.matchAll(/(?<![\w$.])([\w$]+)\s*\(/g)) {
      const name = match[1];
      const binding = imports.get(name);
      if (!binding) {
        // Función auxiliar del mismo archivo (p. ej. verifyCurrentUserHasAccessToPost()).
        const localLibrary = await this.memo(`${filePath}#local#${name}`, async () => {
          const fn = /^(if|for|while|switch|catch|function|return|await|typeof)$/.test(name) ? null : findFunction(fileCode, name);
          return fn && fn.body !== code ? this.sessionLibrary(fn.body, filePath, depth + 1) : null;
        });
        if (localLibrary) return localLibrary;
        continue;
      }
      const target = this.loader.resolve(filePath, binding.specifier);
      if (!target) continue;
      const library = await this.memo(`${target}#${binding.imported}`, async () => {
        const targetCode = await this.loader.load(target);
        if (!targetCode) return null;
        const local = binding.imported === 'default' ? resolveExportedLocal(targetCode, 'default') : binding.imported;
        const fn = local ? findFunction(targetCode, local) : null;
        return fn ? this.sessionLibrary(fn.body, target, depth + 1) : null;
      });
      if (library) return library;
    }
    return null;
  }

  async sessionRequirement(code: string, filePath: string): Promise<AuthRequirement | undefined> {
    const library = await this.sessionLibrary(code, filePath);
    if (library) return { type: 'session', cookie: await this.cookieFor(library) };
    // Guard directo con cookies.get('cookieName') + 401 (Astro / Web Standard).
    const cookieGet = /\bcookies\s*\.\s*get\s*\(\s*(['"`])([^'"`]+)\1\s*\)/.exec(code);
    if (cookieGet && /\b401\b/.test(code)) {
      return { type: 'session', cookie: cookieGet[2] };
    }
    return undefined;
  }

  private middleware?: Promise<((route: string) => boolean) | null>;

  /**
   * Protección global del middleware/proxy de Next.js: devuelve una función que indica si
   * una ruta de la API queda protegida por sesión, o `null` si el middleware no protege la API.
   */
  nextMiddleware(): Promise<((route: string) => boolean) | null> {
    this.middleware ??= this.readNextMiddleware();
    return this.middleware;
  }

  async middlewareCookie(): Promise<string> {
    const deps = await this.deps;
    if (deps['better-auth']) return this.cookieFor('better-auth');
    if (deps['@clerk/nextjs']) return this.cookieFor('clerk');
    return this.cookieFor('next-auth');
  }

  private async readNextMiddleware(): Promise<((route: string) => boolean) | null> {
    const candidates = ['middleware', 'proxy'].flatMap((name) =>
      ['', 'src'].flatMap((dir) => ['ts', 'js', 'mjs'].map((ext) => path.join(this.cwd, dir, `${name}.${ext}`))),
    );
    const rewrites = await readNextApiRewrites(this.cwd, this.loader);

    for (const file of candidates) {
      const code = await this.loader.load(file);
      if (!code) continue;

      const protects =
        /export\s+default\s+(?:auth|withAuth|clerkMiddleware|authMiddleware)\s*\(/.test(code) ||
        /export\s*\{\s*auth\s+as\s+(?:middleware|proxy|default)\s*\}/.test(code) ||
        (/(getToken|getSessionCookie|auth\.api\.getSession|req\.auth|getServerSession)\b/.test(code) && /(redirect|status:\s*401|unauthorized)/i.test(code));
      if (!protects) return null;

      const matcherBlock = /matcher\s*:\s*(\[[\s\S]*?\]|(['"`])[^'"`]*\2)/.exec(code);
      const matchers = matcherBlock
        ? [...matcherBlock[1].matchAll(/(['"`])((?:\\.|(?!\1).)*)\1/g)].map((m) => parseStringLiteral(m[0]) ?? m[2])
        : ['/:path*'];
      const regexes = matchers.map(matcherToRegex).filter((regex): regex is RegExp => regex !== null);

      // Rutas públicas: literales de ruta fuera de `matcher` (prefijos o globs `*`/`**`).
      // Ignoramos `/`, `/api`, `/api/`, `/_next*` y URLs completas.
      const codeWithoutMatcher = matcherBlock ? code.replace(matcherBlock[0], '') : code;
      const publicMatchers = [...codeWithoutMatcher.matchAll(/(['"`])(\/[a-zA-Z0-9._:/-]*(?:\*+[^'"`\s]*)?)\1/g)]
        .map((m) => m[2])
        .filter((pattern) => pattern !== '/' && pattern !== '/api' && pattern !== '/api/' && !pattern.startsWith('/_next') && !pattern.includes('//'))
        .map(compileMiddlewareGlob);

      return (route: string) => {
        if (!regexes.some((regex) => regex.test(route))) return false;
        if (publicMatchers.some((matches) => matches(route))) return false;
        const rewriteSources = rewrites.get(route) ?? [];
        return !rewriteSources.some((source) => publicMatchers.some((matches) => matches(source)));
      };
    }
    return null;
  }
}

function compileMiddlewareGlob(pattern: string): (route: string) => boolean {
  if (!pattern.includes('*')) return (route: string) => route.startsWith(pattern);
  const regexSource = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    // Un solo paso para no reescribir el `*` de `.*` generado por `**`.
    .replace(/\*\*|\*/g, (token) => (token === '**' ? '.*' : '[^/]+'));
  const regex = new RegExp(`^${regexSource}$`);
  return (route: string) => regex.test(route);
}

/** Lee `rewrites()` estáticos de `next.config.*` que exponen destinos `/api/...` bajo otra ruta pública. */
async function readNextApiRewrites(cwd: string, loader: SourceLoader): Promise<Map<string, string[]>> {
  const byDest = new Map<string, string[]>();
  for (const ext of ['js', 'mjs', 'ts', 'cjs', 'mts']) {
    const code = await loader.load(path.join(cwd, `next.config.${ext}`));
    if (!code || !/\brewrites\b/.test(code)) continue;
    for (const match of code.matchAll(/\{[^{}]*\bsource\s*:\s*(['"`])(\/[^'"`\s]+)\1[^{}]*\bdestination\s*:\s*(['"`])(\/api\/[^'"`\s]+)\3[^{}]*\}/g)) {
      const source = match[2];
      const dest = match[4];
      byDest.set(dest, [...(byDest.get(dest) ?? []), source]);
    }
    for (const match of code.matchAll(/\{[^{}]*\bdestination\s*:\s*(['"`])(\/api\/[^'"`\s]+)\1[^{}]*\bsource\s*:\s*(['"`])(\/[^'"`\s]+)\3[^{}]*\}/g)) {
      const dest = match[2];
      const source = match[4];
      byDest.set(dest, [...(byDest.get(dest) ?? []), source]);
    }
    break;
  }
  return byDest;
}

/** Convierte un matcher de Next.js (sintaxis path-to-regexp con grupos regex) en una RegExp. */
function matcherToRegex(matcher: string): RegExp | null {
  const source = matcher
    .replace(/:[\w]+\*/g, '.*')
    .replace(/:[\w]+\+/g, '.+')
    .replace(/:[\w]+\?/g, '[^/]*')
    .replace(/:[\w]+/g, '[^/]+');
  try {
    return new RegExp(`^${source}$`);
  } catch {
    return null;
  }
}
