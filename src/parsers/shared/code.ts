/**
 * Utilidades léxicas mínimas para analizar código JS/TS sin un parser completo.
 * Todas respetan strings, template literals y (heurísticamente) literales regex,
 * de modo que llaves o `//` dentro de un string no rompen el análisis.
 */

const REGEX_PRECEDERS = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '~', '^']);

function isRegexStart(code: string, index: number): boolean {
  let i = index - 1;
  while (i >= 0 && /\s/.test(code[i])) i--;
  if (i < 0) return true;
  if (REGEX_PRECEDERS.has(code[i])) return true;
  const before = code.slice(Math.max(0, i - 5), i + 1);
  return /\b(return|typeof|case|in|of)$/.test(before);
}

/** Devuelve el índice del carácter que cierra el string/template/regex que abre en `start`. */
function skipLiteral(code: string, start: number): number {
  const quote = code[start];
  let i = start + 1;

  if (quote === '/') {
    let inClass = false;
    for (; i < code.length; i++) {
      const char = code[i];
      if (char === '\\') { i++; continue; }
      if (char === '\n') return i - 1;
      if (char === '[') inClass = true;
      else if (char === ']') inClass = false;
      else if (char === '/' && !inClass) return i;
    }
    return code.length - 1;
  }

  for (; i < code.length; i++) {
    const char = code[i];
    if (char === '\\') { i++; continue; }
    if (quote === '`' && char === '$' && code[i + 1] === '{') {
      i = findMatching(code, i + 1);
      if (i === -1) return code.length - 1;
      continue;
    }
    if (char === quote) return i;
    if (quote !== '`' && char === '\n') return i - 1;
  }
  return code.length - 1;
}

function isLiteralStart(code: string, index: number): boolean {
  const char = code[index];
  if (char === '"' || char === "'" || char === '`') return true;
  if (char === '/' && code[index + 1] !== '/' && code[index + 1] !== '*') return isRegexStart(code, index);
  return false;
}

/**
 * Reemplaza comentarios por espacios (conservando saltos de línea y longitud),
 * sin tocar el contenido de strings, templates ni regex.
 */
export function stripComments(code: string): string {
  let out = '';
  let i = 0;
  while (i < code.length) {
    const char = code[i];
    const next = code[i + 1];

    if (char === '/' && next === '/') {
      const end = code.indexOf('\n', i);
      const stop = end === -1 ? code.length : end;
      out += ' '.repeat(stop - i);
      i = stop;
      continue;
    }

    if (char === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2);
      const stop = end === -1 ? code.length : end + 2;
      out += code.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
      continue;
    }

    if (isLiteralStart(code, i)) {
      const end = skipLiteral(code, i);
      out += code.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    out += char;
    i++;
  }
  return out;
}

const PAIRS: Record<string, string> = { '(': ')', '{': '}', '[': ']' };

/**
 * Dado el índice de `(`, `{` o `[`, devuelve el índice de su cierre correspondiente
 * (o -1 si no está balanceado). Asume que los comentarios ya fueron eliminados.
 */
export function findMatching(code: string, openIndex: number): number {
  const open = code[openIndex];
  const close = PAIRS[open];
  if (!close) return -1;

  let depth = 0;
  for (let i = openIndex; i < code.length; i++) {
    const char = code[i];
    if (i > openIndex && isLiteralStart(code, i)) {
      i = skipLiteral(code, i);
      continue;
    }
    if (char === open) depth++;
    else if (char === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Divide `content` por `separator` solo en el nivel superior (fuera de paréntesis, llaves, corchetes y strings). */
export function splitTopLevel(content: string, separator = ','): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';

  for (let i = 0; i < content.length; i++) {
    const char = content[i];
    if (isLiteralStart(content, i)) {
      const end = skipLiteral(content, i);
      current += content.slice(i, end + 1);
      i = end;
      continue;
    }
    if (char === '(' || char === '{' || char === '[') depth++;
    else if (char === ')' || char === '}' || char === ']') depth--;

    if (char === separator && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/** Devuelve el valor de un literal string (`'x'`, `"x"` o `` `x` `` sin interpolación), o `null`. */
export function parseStringLiteral(text: string): string | null {
  const match = text.trim().match(/^(['"`])((?:\\.|(?!\1)[^\\])*)\1$/s);
  if (!match) return null;
  if (match[1] === '`' && match[2].includes('${')) return null;
  return match[2].replace(/\\(.)/g, '$1');
}

/**
 * Convierte un literal JS simple (string, número, booleano, null, array u objeto
 * con claves simples) en un valor. Devuelve `undefined` si no es estático.
 */
export function parseLiteralValue(text: string): unknown {
  const trimmed = text.trim();
  const str = parseStringLiteral(trimmed);
  if (str !== null) return str;
  if (/^-?\d+(?:_\d+)*(?:\.\d+(?:_\d+)*)?$/.test(trimmed)) return Number(trimmed.replace(/_/g, ''));
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;

  if (trimmed.startsWith('[') && findMatching(trimmed, 0) === trimmed.length - 1) {
    const items = splitTopLevel(trimmed.slice(1, -1)).map(parseLiteralValue);
    return items.some((item) => item === undefined) ? undefined : items;
  }

  if (trimmed.startsWith('{') && findMatching(trimmed, 0) === trimmed.length - 1) {
    const result: Record<string, unknown> = {};
    for (const prop of splitTopLevel(trimmed.slice(1, -1))) {
      const colon = prop.indexOf(':');
      if (colon === -1) return undefined;
      const key = parseStringLiteral(prop.slice(0, colon)) ?? prop.slice(0, colon).trim();
      const value = parseLiteralValue(prop.slice(colon + 1));
      if (value === undefined) return undefined;
      result[key] = value;
    }
    return result;
  }

  return undefined;
}

/**
 * Devuelve las propiedades de un objeto literal como texto crudo:
 * `{ method: 'GET', handler, run(req) {...} }` -> `method -> "'GET'"`, `handler -> "handler"`, `run -> "function (req) {...}"`.
 */
export function objectLiteralProps(text: string): Map<string, string> {
  const props = new Map<string, string>();
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || findMatching(trimmed, 0) !== trimmed.length - 1) return props;

  for (const prop of splitTopLevel(trimmed.slice(1, -1))) {
    const method = /^(?:async\s+)?([\w$]+)\s*\(/.exec(prop);
    const colon = prop.search(/:/);
    if (method && (colon === -1 || prop.indexOf('(') < colon)) {
      props.set(method[1], `function ${prop.slice(prop.indexOf('('))}`);
      continue;
    }
    if (colon === -1) {
      if (/^[\w$]+$/.test(prop)) props.set(prop, prop);
      continue;
    }
    const rawKey = prop.slice(0, colon);
    const key = parseStringLiteral(rawKey) ?? rawKey.trim();
    props.set(key, prop.slice(colon + 1).trim());
  }
  return props;
}

/** Salta espacios desde `index` y devuelve el primer índice no vacío. */
export function skipWhitespace(code: string, index: number): number {
  let i = index;
  while (i < code.length && /\s/.test(code[i])) i++;
  return i;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Salta una anotación de tipo de retorno (`: Promise<{ ok: boolean }>`) que empieza en `index`
 * y devuelve el índice del primer carácter después de ella.
 */
function skipReturnType(code: string, index: number): number {
  let i = skipWhitespace(code, index);
  if (code[i] !== ':') return i;
  i++;
  let angle = 0;
  for (; i < code.length; i++) {
    const char = code[i];
    if (char === '<') angle++;
    else if (char === '>' && code[i - 1] !== '=') angle--;
    else if (angle === 0 && (char === '{' || (char === '=' && code[i + 1] === '>'))) return i;
    else if (char === '(' || char === '[' || (char === '{' && angle > 0)) {
      const end = findMatching(code, i);
      if (end === -1) return code.length;
      i = end;
    }
  }
  return i;
}

/**
 * Extrae el cuerpo de una función que empieza con su lista de parámetros en `parenIndex`.
 * Soporta funciones normales (`(...) {}`) y flechas (`(...) => {}` o `(...) => expr`).
 */
function extractBodyAfterParams(code: string, parenIndex: number): string | null {
  const paramsEnd = findMatching(code, parenIndex);
  if (paramsEnd === -1) return null;

  let i = skipReturnType(code, paramsEnd + 1);
  i = skipWhitespace(code, i);
  if (code[i] === '=' && code[i + 1] === '>') {
    i = skipWhitespace(code, i + 2);
  }

  if (code[i] === '{') {
    const end = findMatching(code, i);
    return end === -1 ? null : code.slice(i, end + 1);
  }

  // Flecha con expresión: tomar hasta el fin de la sentencia en el nivel superior.
  let depth = 0;
  for (let j = i; j < code.length; j++) {
    const char = code[j];
    if (isLiteralStart(code, j)) { j = skipLiteral(code, j); continue; }
    if (char === '(' || char === '{' || char === '[') depth++;
    else if (char === ')' || char === '}' || char === ']') {
      if (depth === 0) return code.slice(i, j);
      depth--;
    } else if ((char === ';' || char === '\n') && depth === 0) {
      return code.slice(i, j);
    }
  }
  return code.slice(i);
}

/**
 * Devuelve el cuerpo de la expresión de función que empieza en `start`
 * (`async (req) => {...}`, `function () {...}`, `req => expr` o un envoltorio
 * `withAuth(async (req) => {...})`, del que se devuelve el contenido de la llamada).
 */
export function bodyFromFunctionExpression(code: string, start = 0): string | null {
  let i = skipWhitespace(code, start);
  if (code.startsWith('async', i) && !/[\w$]/.test(code[i + 5] ?? '')) {
    i = skipWhitespace(code, i + 5);
  }

  if (code.startsWith('function', i)) {
    const paren = code.indexOf('(', i);
    return paren === -1 ? null : extractBodyAfterParams(code, paren);
  }

  if (code[i] === '(') {
    return extractBodyAfterParams(code, i);
  }

  // Parámetro único sin paréntesis: `req => {...}`
  const singleParam = /^[\w$]+\s*=>/.exec(code.slice(i));
  if (singleParam) {
    const arrow = code.indexOf('=>', i);
    const bodyStart = skipWhitespace(code, arrow + 2);
    if (code[bodyStart] === '{') {
      const end = findMatching(code, bodyStart);
      return end === -1 ? null : code.slice(bodyStart, end + 1);
    }
    return extractBodyAfterParams(`()${code.slice(arrow)}`, 0);
  }

  // Envoltorio: `withAuth(async (req) => {...})` -> usar el contenido de la llamada.
  const call = /^[\w$.]+\s*(?:<[^>]*>)?\s*\(/.exec(code.slice(i));
  if (call) {
    const paren = i + call[0].length - 1;
    const end = findMatching(code, paren);
    return end === -1 ? null : code.slice(paren + 1, end);
  }

  return null;
}

export interface ParamInfo {
  /** Nombre del parámetro, o `null` si es un destructuring (`{ a, b }`). */
  name: string | null;
  /** Anotación de tipo, si la tiene. */
  type?: string;
  /** Claves destructuradas (`{ a, b: c }` -> `a`, `b`). */
  keys?: string[];
  /** Valor por defecto si el parámetro es opcional (`status = 400`). */
  defaultValue?: string;
}

function findDefaultEquals(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const current = text[i];
    if (isLiteralStart(text, i)) { i = skipLiteral(text, i); continue; }
    if ('({[<'.includes(current)) depth++;
    else if (')}]>'.includes(current) && !(current === '>' && text[i - 1] === '=')) depth--;
    else if (current === '=' && text[i + 1] !== '>' && text[i - 1] !== '=' && depth === 0) return i;
  }
  return -1;
}

/** Separa una lista de parámetros (`req: Request, { params }: Ctx, x = 1`) en nombres y tipos. */
export function parseParams(paramsText: string): ParamInfo[] {
  return splitTopLevel(paramsText).map((raw) => {
    let text = raw.replace(/^(?:@[\w$.]+(?:\([^)]*\))?\s*)+/, '').replace(/^(?:(?:public|private|protected|readonly|override)\s+)+/, '').trim();
    text = text.replace(/^\.\.\./, '');
    // Separar el valor por defecto en el nivel superior (sin confundir con `=>`).
    const eq = findDefaultEquals(text);
    const withoutDefault = (eq === -1 ? text : text.slice(0, eq)).trim();
    const defaultValue = eq === -1 ? undefined : text.slice(eq + 1).trim() || undefined;
    const colon = findTopLevelChar(withoutDefault, ':');
    const binding = (colon === -1 ? withoutDefault : withoutDefault.slice(0, colon)).trim().replace(/\?$/, '');
    const type = colon === -1 ? undefined : withoutDefault.slice(colon + 1).trim();
    if (binding.startsWith('{')) {
      const keys = splitTopLevel(binding.slice(1, -1)).map((part) => part.split(/[:=]/)[0].trim().replace(/^\.\.\./, '')).filter(Boolean);
      return { name: null, type, keys, ...(defaultValue ? { defaultValue } : {}) };
    }
    return { name: /^[\w$]+$/.test(binding) ? binding : null, type, ...(defaultValue ? { defaultValue } : {}) };
  });
}

/** Índice del primer `char` fuera de paréntesis, llaves, corchetes, genéricos y strings. */
export function findTopLevelChar(text: string, char: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const current = text[i];
    if (isLiteralStart(text, i)) { i = skipLiteral(text, i); continue; }
    if ('({[<'.includes(current)) depth++;
    else if (')}]>'.includes(current) && !(current === '>' && text[i - 1] === '=')) depth--;
    else if (current === char && depth === 0) return i;
  }
  return -1;
}

export interface FunctionInfo {
  params: ParamInfo[];
  returnType?: string;
  body: string;
}

function functionAt(code: string, parenIndex: number): FunctionInfo | null {
  const close = findMatching(code, parenIndex);
  if (close === -1) return null;
  const afterParams = skipWhitespace(code, close + 1);
  let returnType: string | undefined;
  if (code[afterParams] === ':') {
    const end = skipReturnType(code, afterParams);
    returnType = code.slice(afterParams + 1, end).trim() || undefined;
  }
  const body = extractBodyAfterParams(code, parenIndex);
  return body === null ? null : { params: parseParams(code.slice(parenIndex + 1, close)), returnType, body };
}

/** Extrae parámetros, tipo de retorno y cuerpo de una función en línea (`(req, res): T => {...}`). */
export function functionFromExpression(code: string, start = 0): FunctionInfo | null {
  let i = skipWhitespace(code, start);
  if (code.startsWith('async', i) && !/[\w$]/.test(code[i + 5] ?? '')) {
    i = skipWhitespace(code, i + 5);
  }
  if (code.startsWith('function', i)) {
    const paren = code.indexOf('(', i);
    return paren === -1 ? null : functionAt(code, paren);
  }
  if (code[i] === '(') {
    return functionAt(code, i);
  }
  const single = /^([\w$]+)\s*=>/.exec(code.slice(i));
  if (single) {
    const body = bodyFromFunctionExpression(code, i);
    return body === null ? null : { params: [{ name: single[1] }], body };
  }
  const body = bodyFromFunctionExpression(code, start);
  return body === null ? null : { params: [], body };
}

/**
 * Busca la función o método `name` y devuelve sus parámetros y cuerpo. Soporta declaraciones,
 * `const name = (async) (...) => {}`, `const name = function (...) {}` y métodos de clase u objeto.
 */
export function findFunction(code: string, name: string, depth = 0): FunctionInfo | null {
  if (depth > 3) return null;
  const escaped = escapeRegExp(name);

  const declaration = new RegExp(`(?:^|[^\\w$.])(?:async\\s+)?function\\s*\\*?\\s*${escaped}\\s*(?:<[^>]*>)?\\s*\\(`, 'm').exec(code);
  if (declaration) return functionAt(code, declaration.index + declaration[0].length - 1);

  const assignment = new RegExp(`(?:^|[^\\w$.])(?:const|let|var)\\s+${escaped}\\s*(?::[^=]+)?=(?!=)`, 'm').exec(code);
  if (assignment) {
    let i = skipWhitespace(code, assignment.index + assignment[0].length);
    if (code.startsWith('async', i) && !/[\w$]/.test(code[i + 5] ?? '')) i = skipWhitespace(code, i + 5);
    if (code.startsWith('function', i)) {
      const paren = code.indexOf('(', i);
      return paren === -1 ? null : functionAt(code, paren);
    }
    if (code[i] === '(') return functionAt(code, i);
    const single = /^([\w$]+)\s*=>/.exec(code.slice(i));
    if (single) {
      const body = bodyFromFunctionExpression(code, i);
      return body === null ? null : { params: [{ name: single[1] }], body };
    }
    const alias = /^([\w$]+)\s*;?\s*$/m.exec(code.slice(i, code.indexOf('\n', i) === -1 ? undefined : code.indexOf('\n', i)));
    if (alias && alias[1] !== name) return findFunction(code, alias[1], depth + 1);
  }

  const method = new RegExp(`(?:^|[\\s;{},])(?:(?:public|private|protected|static|async|override)\\s+)*${escaped}\\s*(?:<[^>]*>)?\\s*\\(`, 'gm');
  for (const match of code.matchAll(method)) {
    const paren = match.index! + match[0].length - 1;
    const close = findMatching(code, paren);
    if (close === -1) continue;
    const after = skipWhitespace(code, skipReturnType(code, close + 1));
    if (code[after] !== '{') continue;
    return functionAt(code, paren);
  }
  return null;
}

/**
 * Busca la función `name` (declaración, `const name = ...` con flecha/función,
 * o envuelta como `const name = withAuth(async (req) => {...})`) y devuelve su cuerpo.
 * Si `name` es un alias de otro identificador (`const GET = handler`), lo resuelve.
 */
export function findFunctionBody(code: string, name: string, depth = 0): string | null {
  if (depth > 3) return null;
  const escaped = escapeRegExp(name);

  const declaration = new RegExp(`(?:^|[^\\w$.])(?:async\\s+)?function\\s*\\*?\\s*${escaped}\\s*(?:<[^>]*>)?\\s*\\(`, 'm');
  const declMatch = declaration.exec(code);
  if (declMatch) {
    const parenIndex = declMatch.index + declMatch[0].length - 1;
    return extractBodyAfterParams(code, parenIndex);
  }

  const assignment = new RegExp(`(?:^|[^\\w$.])(?:const|let|var)\\s+${escaped}\\s*(?::[^=]+)?=(?!=)`, 'm');
  const assignMatch = assignment.exec(code);
  if (!assignMatch) return null;

  const i = skipWhitespace(code, assignMatch.index + assignMatch[0].length);
  const body = bodyFromFunctionExpression(code, i);
  if (body !== null) return body;

  // Alias: `const GET = handler;`
  const alias = /^([\w$]+)\s*;?/.exec(code.slice(i));
  if (alias && alias[1] !== name) {
    return findFunctionBody(code, alias[1], depth + 1);
  }

  return null;
}

export interface ImportBinding {
  /** Nombre exportado en el módulo de origen (`default` para imports por defecto). */
  imported: string;
  specifier: string;
}

/** Mapea nombres locales importados a su origen: `import { a as b } from './x'` -> `b -> { imported: 'a', specifier: './x' }`. */
export function parseImports(code: string): Map<string, ImportBinding> {
  const bindings = new Map<string, ImportBinding>();
  const importRegex = /import\s+(?:type\s+)?([\s\S]*?)\s+from\s+(['"])([^'"]+)\2/g;

  for (const match of code.matchAll(importRegex)) {
    const clause = match[1].trim();
    const specifier = match[3];

    const named = clause.match(/\{([\s\S]*)\}/);
    if (named) {
      for (const part of named[1].split(',')) {
        const cleaned = part.trim().replace(/^type\s+/, '');
        if (!cleaned) continue;
        const [imported, local] = cleaned.split(/\s+as\s+/).map((s) => s.trim());
        bindings.set(local ?? imported, { imported, specifier });
      }
    }

    const namespace = clause.match(/\*\s+as\s+([\w$]+)/);
    if (namespace) {
      bindings.set(namespace[1], { imported: '*', specifier });
    }

    const defaultName = clause.replace(/\{[\s\S]*\}/, '').replace(/\*\s+as\s+[\w$]+/, '').replace(/,/g, '').trim();
    if (defaultName && /^[\w$]+$/.test(defaultName)) {
      bindings.set(defaultName, { imported: 'default', specifier });
    }
  }

  // CommonJS: const x = require('./x'); const { a, b: c } = require('./x')
  const requireRegex = /(?:const|let|var)\s+(\{[^}]*\}|[\w$]+)\s*=\s*require\s*\(\s*(['"])([^'"]+)\2\s*\)(\s*\.\s*[\w$]+)?/g;
  for (const match of code.matchAll(requireRegex)) {
    const target = match[1];
    const specifier = match[3];
    const member = match[4]?.replace(/[\s.]/g, '');
    if (target.startsWith('{')) {
      for (const part of target.slice(1, -1).split(',')) {
        const [imported, local] = part.split(':').map((s) => s.trim());
        if (imported) bindings.set(local ?? imported, { imported, specifier });
      }
    } else {
      bindings.set(target, { imported: member ?? 'default', specifier });
    }
  }

  return bindings;
}

/**
 * Devuelve el identificador local que un módulo exporta como `exportedName`
 * (`default` incluido), soportando ESM y CommonJS. Devuelve `null` si no es un identificador.
 */
export function resolveExportedLocal(code: string, exportedName: string): string | null {
  if (exportedName === 'default') {
    const esm = /export\s+default\s+([\w$]+)\s*(?:(?:satisfies|as)\s+[\w$.<>\[\]]+\s*)?;?\s*(?:$|\n)/.exec(code);
    if (esm && !['function', 'class', 'async'].includes(esm[1])) return esm[1];
    const named = /export\s+default\s+(?:async\s+)?(?:function|class)\s*\*?\s*([\w$]+)/.exec(code);
    if (named) return named[1];
    const cjs = /module\.exports\s*=\s*([\w$]+)\s*;?\s*(?:$|\n)/.exec(code);
    if (cjs) return cjs[1];
    return null;
  }

  const escaped = escapeRegExp(exportedName);
  if (new RegExp(`export\\s+(?:const|let|var|(?:async\\s+)?function\\s*\\*?|class)\\s+${escaped}\\b`).test(code)) {
    return exportedName;
  }
  for (const block of code.matchAll(/export\s*\{([^}]*)\}(?!\s*from)/g)) {
    for (const part of block[1].split(',')) {
      const [local, exported] = part.trim().split(/\s+as\s+/).map((s) => s.trim());
      if ((exported ?? local) === exportedName) return local;
    }
  }
  const cjsMember = new RegExp(`(?:module\\.)?exports\\.${escaped}\\s*=\\s*([\\w$]+)`).exec(code);
  if (cjsMember) return cjsMember[1];
  const cjsObject = /module\.exports\s*=\s*\{([^}]*)\}/.exec(code);
  if (cjsObject) {
    for (const part of cjsObject[1].split(',')) {
      const [key, value] = part.split(':').map((s) => s.trim());
      if (key === exportedName) return value ?? key;
    }
  }
  return null;
}

/** Busca un método de clase u objeto (`async create(req, res) {...}`) y devuelve su cuerpo. */
export function findMethodBody(code: string, name: string): string | null {
  const pattern = new RegExp(`(?:^|[\\s;{},])(?:(?:public|private|protected|static|async|override)\\s+)*${escapeRegExp(name)}\\s*(?:<[^>]*>)?\\s*\\(`, 'gm');
  for (const match of code.matchAll(pattern)) {
    const paren = match.index! + match[0].length - 1;
    const close = findMatching(code, paren);
    if (close === -1) continue;
    let i = skipReturnType(code, close + 1);
    i = skipWhitespace(code, i);
    if (code[i] === '{') {
      const end = findMatching(code, i);
      if (end !== -1) return code.slice(i, end + 1);
    }
  }
  return null;
}
