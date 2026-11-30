import type { JsonSchema } from '../../types.js';
import { findFunction, findMatching, objectLiteralProps, parseImports, parseLiteralValue, resolveExportedLocal, splitTopLevel } from './code.js';
import type { SourceLoader } from './source.js';

/**
 * Fallback estático para backends Express/Mongoose sin librería de validación:
 * si `req.body` (o su alias) se pasa directo a `Model.create(...)`, `new Model(...)`
 * o `Model.findByIdAndUpdate(..., req.body)` (incluso a través de un servicio de 1 salto),
 * extrae los campos del `new mongoose.Schema({ ... })` del modelo importado.
 */

const MAX_DEPTH = 2;

function escapeReg(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mongooseTypeToSchema(rawType: string, seen: Set<string>, depth: number): JsonSchema | null {
  if (depth > MAX_DEPTH) return null;
  const trimmed = rawType.trim();

  if (trimmed.startsWith('[') && findMatching(trimmed, 0) === trimmed.length - 1) {
    const innerText = trimmed.slice(1, -1).trim();
    const inner = innerText.startsWith('{')
      ? mongooseFieldToSchema(innerText, seen, depth + 1)?.schema
      : mongooseTypeToSchema(innerText, seen, depth + 1);
    return { type: 'array', items: inner ?? {} };
  }

  const normalized = trimmed.replace(/^mongoose\s*\.\s*(?:Schema\s*\.\s*)?(?:Types\s*\.\s*)?/, '').replace(/^Schema\s*\.\s*Types\s*\.\s*/, '');
  if (/^(?:String|'String'|"String")$/.test(normalized)) return { type: 'string' };
  if (/^(?:Number|'Number'|"Number")$/.test(normalized)) return { type: 'number' };
  if (/^(?:Boolean|'Boolean'|"Boolean")$/.test(normalized)) return { type: 'boolean' };
  if (/^(?:Date|'Date'|"Date")$/.test(normalized)) return { type: 'string', format: 'date-time' };
  if (/^(?:ObjectId|'ObjectId'|"ObjectId")$/.test(normalized)) return { type: 'string', pattern: '^[0-9a-fA-F]{24}$' };
  if (/^(?:Mixed|Object|'Object'|"Object")$/.test(normalized)) return { type: 'object' };
  if (/^(?:Array|'Array'|"Array")$/.test(normalized)) return { type: 'array', items: {} };
  return null;
}

function mongooseFieldToSchema(expr: string, seen: Set<string>, depth: number): { schema: JsonSchema; required: boolean } | null {
  if (depth > MAX_DEPTH) return null;
  const trimmed = expr.trim();

  if (trimmed.startsWith('{') && findMatching(trimmed, 0) === trimmed.length - 1) {
    const props = objectLiteralProps(trimmed);
    const typeExpr = props.get('type');
    // Subdocumento embebido: `{ city: String, zip: String }` sin propiedad `type`.
    if (!typeExpr) {
      const sub = parseMongooseObject(trimmed, seen, depth + 1);
      return sub ? { schema: sub, required: false } : null;
    }

    const base = mongooseTypeToSchema(typeExpr, seen, depth + 1) ?? {};
    const requiredVal = props.get('required')?.trim();
    const required = Boolean(requiredVal === 'true' || (requiredVal?.startsWith('[') && /^\[\s*true\b/.test(requiredVal)));

    const enumRaw = props.get('enum');
    let enumValues: unknown[] | undefined;
    if (enumRaw) {
      const lit = parseLiteralValue(enumRaw);
      if (Array.isArray(lit) && lit.length > 0) {
        enumValues = lit;
      } else if (enumRaw.trim().startsWith('{')) {
        const valuesProp = objectLiteralProps(enumRaw.trim()).get('values');
        const valuesLit = valuesProp ? parseLiteralValue(valuesProp) : undefined;
        if (Array.isArray(valuesLit) && valuesLit.length > 0) enumValues = valuesLit;
      }
    }

    const defRaw = props.get('default');
    const defLit = defRaw ? parseLiteralValue(defRaw) : undefined;

    const schema: JsonSchema = {
      ...base,
      ...(enumValues ? { enum: enumValues } : {}),
      ...(defLit !== undefined ? { default: defLit } : {}),
    };
    return Object.keys(schema).length > 0 ? { schema, required } : null;
  }

  const direct = mongooseTypeToSchema(trimmed, seen, depth + 1);
  return direct ? { schema: direct, required: false } : null;
}

function parseMongooseObject(bodyText: string, seen: Set<string>, depth = 0): JsonSchema | null {
  if (depth > MAX_DEPTH) return null;
  const props = objectLiteralProps(bodyText);
  if (props.size === 0) return null;

  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];

  for (const [key, value] of props) {
    if (!key || key.startsWith('...')) continue;
    const parsed = mongooseFieldToSchema(value, seen, depth);
    if (!parsed) continue;
    properties[key] = parsed.schema;
    if (parsed.required) required.push(key);
  }

  if (Object.keys(properties).length === 0) return null;
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}

async function resolveModelSchemaFromFile(modelName: string, filePath: string, loader: SourceLoader): Promise<JsonSchema | null> {
  const code = await loader.load(filePath);
  if (!code) return null;

  const binding = parseImports(code).get(modelName);
  if (!binding) return null;
  const target = loader.resolve(filePath, binding.specifier);
  const targetCode = target ? await loader.load(target) : null;
  if (!target || !targetCode) return null;

  // Buscar `new mongoose.Schema({ ... })` o `new Schema({ ... })` en el archivo del modelo.
  const schemaCtor = /new\s+(?:[\w$]+\s*\.\s*)?Schema\s*\(\s*\{/.exec(targetCode);
  if (!schemaCtor) return null;
  const open = schemaCtor.index + schemaCtor[0].length - 1;
  const close = findMatching(targetCode, open);
  if (close === -1) return null;

  return parseMongooseObject(targetCode.slice(open, close + 1), new Set());
}

function findDirectModelForExpr(code: string, expr: string): string | null {
  const escaped = escapeReg(expr);
  // new Model(expr) / new Model({ ...expr })
  const newCall = new RegExp(`new\\s+([A-Z][\\w$]*)\\s*\\(\\s*(?:\\{\\s*\\.\\.\\.)?${escaped}\\b`).exec(code);
  if (newCall) return newCall[1];

  // Model.create(expr) / Model.findByIdAndUpdate(id, expr, ...) / Model.updateOne(filter, expr)
  const methodRe = /([A-Z][\w$]*)\s*\.\s*(?:create|insertMany|findByIdAndUpdate|findOneAndUpdate|updateOne|updateMany)\s*\(/g;
  for (const match of code.matchAll(methodRe)) {
    const open = match.index! + match[0].length - 1;
    const close = findMatching(code, open);
    if (close === -1) continue;
    const args = splitTopLevel(code.slice(open + 1, close));
    const matchesExpr = args.some((arg) => {
      const compact = arg.replace(/\s+/g, '');
      const target = expr.replace(/\s+/g, '');
      return compact === target || compact === `{...${target}}` || compact.startsWith(`{...${target},`);
    });
    if (matchesExpr) return match[1];
  }
  return null;
}

/**
 * Infere un JsonSchema desde un modelo Mongoose cuando `req.body` (o alias) se pasa
 * directamente a un método de Mongoose en el handler o en un helper/servicio de 1 salto.
 */
export async function inferMongooseBodySchema(
  handlerBody: string,
  exprs: string[],
  filePath: string,
  loader: SourceLoader,
  depth = 0,
  seen: Set<string> = new Set(),
): Promise<JsonSchema | null> {
  if (depth > MAX_DEPTH) return null;

  for (const expr of exprs) {
    const model = findDirectModelForExpr(handlerBody, expr);
    if (model) {
      const schema = await resolveModelSchemaFromFile(model, filePath, loader);
      if (schema) return schema;
    }
  }

  if (depth >= 1) return null;

  // Seguir 1 salto a un servicio/helper (`createArticleService(body)` -> `Article.create(data)`).
  const code = (await loader.load(filePath)) ?? handlerBody;
  const imports = parseImports(code);
  for (const expr of exprs) {
    const escaped = escapeReg(expr);
    for (const match of handlerBody.matchAll(new RegExp(`([\\w$]+)\\s*\\(([^)]*)\\)`, 'g'))) {
      const fnName = match[1];
      if (/^(?:if|for|while|switch|catch|return|await|typeof|new)$/.test(fnName)) continue;
      const args = splitTopLevel(match[2]);
      const argIdx = args.findIndex((a) => new RegExp(`^(?:\\{\\s*\\.\\.\\.)?${escaped}\\b`).test(a.trim()));
      if (argIdx === -1) continue;

      const visitKey = `${filePath}#${fnName}#${argIdx}`;
      if (seen.has(visitKey)) continue;
      seen.add(visitKey);

      let targetFile = filePath;
      let fn = findFunction(code, fnName);
      if (!fn) {
        const binding = imports.get(fnName);
        if (!binding) continue;
        const resolved = loader.resolve(filePath, binding.specifier);
        const resolvedCode = resolved ? await loader.load(resolved) : null;
        if (!resolved || !resolvedCode) continue;
        targetFile = resolved;
        const exported = binding.imported === 'default'
          ? resolveExportedLocal(resolvedCode, 'default') ?? fnName
          : resolveExportedLocal(resolvedCode, binding.imported) ?? binding.imported;
        fn = findFunction(resolvedCode, exported);
      }
      const paramName = fn?.params[argIdx]?.name;
      if (!fn || !paramName) continue;
      const nested = await inferMongooseBodySchema(fn.body, [paramName], targetFile, loader, depth + 1, seen);
      if (nested) return nested;
    }
  }

  return null;
}
