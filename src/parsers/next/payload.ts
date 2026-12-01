import { existsSync } from 'node:fs';
import path from 'node:path';
import type { AuthRequirement, Endpoint, HttpMethod, JsonSchema, MethodMetadata } from '../../types.js';
import { findMatching, objectLiteralProps, parseImports, parseLiteralValue, parseStringLiteral, resolveExportedLocal, splitTopLevel } from '../shared/code.js';
import { applyBody } from '../shared/metadata.js';
import type { SourceLoader } from '../shared/source.js';

/**
 * Síntesis estática de rutas REST generadas en runtime por Payload CMS (`payload.config.*`):
 * colecciones (`/api/<slug>`, `/api/<slug>/:id`), endpoints `auth` (`/login`, `/logout`, `/me`,
 * `/refresh-token`), colecciones `upload` (`multipart/form-data`) y globales (`/api/globals/<slug>`).
 */

const MAX_DEPTH = 4;
const PAYLOAD_COOKIE = 'payload-token';
const PAYLOAD_AUTH: AuthRequirement = { type: 'session', cookie: PAYLOAD_COOKIE };

const STANDARD_METHODS: readonly HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

async function configCandidates(cwd: string, loader: SourceLoader): Promise<string[]> {
  const dirs = ['', 'src', 'src/payload'];
  const exts = ['ts', 'js', 'mjs'];
  const defaults = dirs.flatMap((dir) => exts.map((ext) => (dir ? `${dir}/payload.config.${ext}` : `payload.config.${ext}`)));
  const pkgRaw = await loader.load(path.join(cwd, 'package.json'));
  const custom: string[] = [];
  if (pkgRaw) {
    for (const match of pkgRaw.matchAll(/PAYLOAD_CONFIG_PATH=([^\s'"&;\\]+)/g)) {
      if (match[1]) custom.push(match[1].replace(/^\.\//, ''));
    }
  }
  return [...new Set([...custom, ...defaults])];
}

function mergeSynthesizedEndpoint(endpoints: Endpoint[], entry: Endpoint) {
  const existing = endpoints.find((ep) => ep.path === entry.path);
  if (!existing) {
    endpoints.push(entry);
    return;
  }
  for (const method of entry.methods) {
    if (existing.methods.includes(method)) continue;
    existing.methods.push(method);
    const meta = entry.methodsMetadata?.[method];
    if (meta) {
      existing.methodsMetadata ??= {};
      existing.methodsMetadata[method] = meta;
    }
  }
}

async function appendCustomEndpoints(
  endpoints: Endpoint[],
  rawList: string | undefined,
  prefix: string,
  configAbs: string,
  cwd: string,
  loader: SourceLoader,
) {
  const trimmed = rawList?.trim();
  if (!trimmed?.startsWith('[') || findMatching(trimmed, 0) !== trimmed.length - 1) return;
  for (const item of splitTopLevel(trimmed.slice(1, -1))) {
    const resolved = await resolveObjectEntry(item, configAbs, loader);
    if (!resolved) continue;
    const epProps = objectLiteralProps(resolved.objectText);
    const epPath = parseStringLiteral(epProps.get('path') ?? '');
    const epMethod = parseStringLiteral(epProps.get('method') ?? '')?.toUpperCase() as HttpMethod | undefined;
    if (!epPath || !epMethod || !STANDARD_METHODS.includes(epMethod)) continue;
    const fullPath = `${prefix}${epPath.startsWith('/') ? epPath : `/${epPath}`}`.replace(/\/+/g, '/');
    const sourceFile = path.relative(cwd, resolved.filePath).replace(/\\/g, '/');
    mergeSynthesizedEndpoint(endpoints, {
      path: fullPath,
      methods: [epMethod],
      fileType: 'rest',
      sourceFile,
      router: 'app',
      methodsMetadata: { [epMethod]: buildMeta({ status: 200 }) },
    });
  }
}

function extractObjectLiteralForSymbol(code: string, symbolName: string): string | null {
  const escaped = symbolName.replace(/\$/g, '\\$');
  const decl = new RegExp(`(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\s*(?::[^=]+)?=\\s*\\{`).exec(code);
  if (!decl) return null;
  const open = decl.index + decl[0].length - 1;
  const close = findMatching(code, open);
  return close === -1 ? null : code.slice(open, close + 1);
}

async function resolveObjectEntry(
  rawEntry: string,
  filePath: string,
  loader: SourceLoader,
  depth = 0,
): Promise<{ objectText: string; filePath: string } | null> {
  if (depth > MAX_DEPTH) return null;
  const trimmed = rawEntry.trim();
  if (trimmed.startsWith('{') && findMatching(trimmed, 0) === trimmed.length - 1) {
    return { objectText: trimmed, filePath };
  }
  if (!/^[\w$]+$/.test(trimmed)) return null;

  const code = await loader.load(filePath);
  if (!code) return null;

  const local = extractObjectLiteralForSymbol(code, trimmed);
  if (local) return { objectText: local, filePath };

  const binding = parseImports(code).get(trimmed);
  if (!binding) return null;
  const target = loader.resolve(filePath, binding.specifier);
  const targetCode = target ? await loader.load(target) : null;
  if (!target || !targetCode) return null;

  if (binding.imported === 'default') {
    const inlineDefault = /export\s+default\s+\{/.exec(targetCode);
    if (inlineDefault) {
      const open = inlineDefault.index + inlineDefault[0].length - 1;
      const close = findMatching(targetCode, open);
      if (close !== -1) return { objectText: targetCode.slice(open, close + 1), filePath: target };
    }
    const localName = resolveExportedLocal(targetCode, 'default');
    if (localName) {
      const obj = extractObjectLiteralForSymbol(targetCode, localName);
      if (obj) return { objectText: obj, filePath: target };
    }
    return null;
  }

  const localName = resolveExportedLocal(targetCode, binding.imported) ?? binding.imported;
  const obj = extractObjectLiteralForSymbol(targetCode, localName);
  return obj ? { objectText: obj, filePath: target } : null;
}

function accessRequiresAuth(rawRule: string | undefined): boolean {
  if (!rawRule) return false;
  const trimmed = rawRule.trim();
  if (!trimmed) return false;
  // Un callback literal `() => true` o `async () => true` indica acceso público explícito.
  if (/^(?:async\s*)?\([^)]*\)\s*=>\s*true\s*;?$/.test(trimmed) || trimmed === 'true') {
    return false;
  }
  return true;
}

function parseSelectOptions(rawOptions: string | undefined): unknown[] | undefined {
  if (!rawOptions) return undefined;
  const trimmed = rawOptions.trim();
  if (!trimmed.startsWith('[') || findMatching(trimmed, 0) !== trimmed.length - 1) return undefined;

  const values: unknown[] = [];
  for (const entry of splitTopLevel(trimmed.slice(1, -1))) {
    const lit = parseLiteralValue(entry);
    if (typeof lit === 'string' || typeof lit === 'number') {
      values.push(lit);
      continue;
    }
    if (entry.trim().startsWith('{')) {
      const valRaw = objectLiteralProps(entry.trim()).get('value');
      const valLit = valRaw ? parseLiteralValue(valRaw) : undefined;
      if (typeof valLit === 'string' || typeof valLit === 'number') values.push(valLit);
    }
  }
  return values.length > 0 ? values : undefined;
}

function parsePayloadFields(
  fieldsArrayRaw: string | undefined,
  depth = 0,
): { properties: Record<string, JsonSchema>; required: string[] } {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  if (depth > MAX_DEPTH || !fieldsArrayRaw) return { properties, required };

  const trimmed = fieldsArrayRaw.trim();
  if (!trimmed.startsWith('[') || findMatching(trimmed, 0) !== trimmed.length - 1) {
    return { properties, required };
  }

  for (const item of splitTopLevel(trimmed.slice(1, -1))) {
    const clean = item.trim();
    if (!clean.startsWith('{') || findMatching(clean, 0) !== clean.length - 1) continue;
    const props = objectLiteralProps(clean);
    const type = parseStringLiteral(props.get('type') ?? '');
    if (!type) continue;

    // Bloques de layout sin campo propio: aplanar sus campos al nivel actual.
    if (type === 'row' || type === 'collapsible') {
      const nested = parsePayloadFields(props.get('fields'), depth + 1);
      Object.assign(properties, nested.properties);
      required.push(...nested.required);
      continue;
    }
    if (type === 'tabs') {
      const tabsRaw = props.get('tabs')?.trim() ?? '';
      if (tabsRaw.startsWith('[') && findMatching(tabsRaw, 0) === tabsRaw.length - 1) {
        for (const tab of splitTopLevel(tabsRaw.slice(1, -1))) {
          if (!tab.trim().startsWith('{')) continue;
          const tabFields = parsePayloadFields(objectLiteralProps(tab.trim()).get('fields'), depth + 1);
          Object.assign(properties, tabFields.properties);
          required.push(...tabFields.required);
        }
      }
      continue;
    }

    const name = parseStringLiteral(props.get('name') ?? '');
    if (!name) continue;

    const isRequired = props.get('required')?.trim() === 'true';
    const hasMany = props.get('hasMany')?.trim() === 'true';
    const minLit = props.get('min') ? parseLiteralValue(props.get('min')!) : undefined;
    const maxLit = props.get('max') ? parseLiteralValue(props.get('max')!) : undefined;
    const minLenLit = props.get('minLength') ? parseLiteralValue(props.get('minLength')!) : undefined;
    const maxLenLit = props.get('maxLength') ? parseLiteralValue(props.get('maxLength')!) : undefined;

    let fieldSchema: JsonSchema | null = null;
    switch (type) {
      case 'text':
      case 'textarea':
      case 'code':
      case 'slug': {
        fieldSchema = { type: 'string' };
        if (typeof minLenLit === 'number') fieldSchema.minLength = minLenLit;
        if (typeof maxLenLit === 'number' && (fieldSchema.minLength === undefined || maxLenLit >= fieldSchema.minLength)) {
          fieldSchema.maxLength = maxLenLit;
        }
        break;
      }
      case 'email':
        fieldSchema = { type: 'string', format: 'email' };
        break;
      case 'number': {
        fieldSchema = { type: 'number' };
        if (typeof minLit === 'number') fieldSchema.minimum = minLit;
        if (typeof maxLit === 'number' && (fieldSchema.minimum === undefined || maxLit >= fieldSchema.minimum)) {
          fieldSchema.maximum = maxLit;
        }
        break;
      }
      case 'checkbox':
        fieldSchema = { type: 'boolean' };
        break;
      case 'date':
        fieldSchema = { type: 'string', format: 'date-time' };
        break;
      case 'select':
      case 'radio': {
        const enumValues = parseSelectOptions(props.get('options'));
        const itemSchema: JsonSchema = enumValues
          ? { type: typeof enumValues[0] === 'number' ? 'number' : 'string', enum: enumValues }
          : { type: 'string' };
        fieldSchema = hasMany ? { type: 'array', items: itemSchema } : itemSchema;
        break;
      }
      case 'point':
        fieldSchema = { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 };
        break;
      case 'relationship':
      case 'upload':
        fieldSchema = hasMany ? { type: 'array', items: { type: 'string' } } : { type: 'string' };
        break;
      case 'richText':
      case 'json':
        fieldSchema = { type: 'object' };
        break;
      case 'blocks':
        fieldSchema = { type: 'array', items: { type: 'object' } };
        break;
      case 'group': {
        const nested = parsePayloadFields(props.get('fields'), depth + 1);
        fieldSchema = {
          type: 'object',
          properties: nested.properties,
          ...(nested.required.length > 0 ? { required: [...new Set(nested.required)] } : {}),
        };
        break;
      }
      case 'array': {
        const nested = parsePayloadFields(props.get('fields'), depth + 1);
        fieldSchema = {
          type: 'array',
          items: {
            type: 'object',
            properties: nested.properties,
            ...(nested.required.length > 0 ? { required: [...new Set(nested.required)] } : {}),
          },
        };
        break;
      }
      default:
        fieldSchema = { type: 'string' };
    }

    properties[name] = fieldSchema;
    if (isRequired) required.push(name);
  }

  return { properties, required: [...new Set(required)] };
}

function buildMeta(options: {
  auth?: boolean;
  bodySchema?: JsonSchema;
  contentType?: 'application/json' | 'multipart/form-data';
  status?: number;
}): MethodMetadata {
  const meta: MethodMetadata = {};
  if (options.auth) meta.auth = PAYLOAD_AUTH;
  if (options.bodySchema) {
    applyBody(meta, {
      contentType: options.contentType ?? 'application/json',
      schema: options.bodySchema,
      source: 'type',
    });
  }
  meta.responses = { [options.status ?? 200]: {} };
  return meta;
}

/**
 * Lee `payload.config.*` y sintetiza los endpoints REST de colecciones y globales de Payload CMS.
 */
export async function scanPayloadRoutes(cwd: string, loader: SourceLoader): Promise<Endpoint[]> {
  let configRel: string | null = null;
  for (const candidate of await configCandidates(cwd, loader)) {
    if (existsSync(path.join(cwd, candidate))) {
      configRel = candidate;
      break;
    }
  }
  if (!configRel) return [];

  const configAbs = path.join(cwd, configRel);
  const code = await loader.load(configAbs);
  if (!code) return [];

  let configObjText: string | null = null;
  const buildCall = /\bbuildConfig\s*\(\s*\{/.exec(code);
  if (buildCall) {
    const open = buildCall.index + buildCall[0].length - 1;
    const close = findMatching(code, open);
    if (close !== -1) configObjText = code.slice(open, close + 1);
  } else {
    const defaultObj = /export\s+default\s+\{/.exec(code);
    if (defaultObj) {
      const open = defaultObj.index + defaultObj[0].length - 1;
      const close = findMatching(code, open);
      if (close !== -1) configObjText = code.slice(open, close + 1);
    }
  }
  if (!configObjText) return [];

  const rootProps = objectLiteralProps(configObjText);
  let apiPrefix = '/api';
  const routesRaw = rootProps.get('routes')?.trim();
  if (routesRaw?.startsWith('{')) {
    const customApi = parseStringLiteral(objectLiteralProps(routesRaw).get('api') ?? '');
    if (customApi) apiPrefix = customApi.startsWith('/') ? customApi.replace(/\/$/, '') : `/${customApi.replace(/\/$/, '')}`;
  }

  const endpoints: Endpoint[] = [];

  const collectionsRaw = rootProps.get('collections')?.trim();
  if (collectionsRaw?.startsWith('[') && findMatching(collectionsRaw, 0) === collectionsRaw.length - 1) {
    for (const entry of splitTopLevel(collectionsRaw.slice(1, -1))) {
      const resolved = await resolveObjectEntry(entry, configAbs, loader);
      if (!resolved) continue;
      const props = objectLiteralProps(resolved.objectText);
      const slug = parseStringLiteral(props.get('slug') ?? '');
      if (!slug) continue;

      const sourceFile = path.relative(cwd, resolved.filePath).replace(/\\/g, '/');
      const isUpload = Boolean(props.get('upload') && props.get('upload')?.trim() !== 'false');
      const isAuth = Boolean(props.get('auth') && props.get('auth')?.trim() !== 'false');

      const accessRaw = props.get('access')?.trim();
      const accessProps = accessRaw?.startsWith('{') ? objectLiteralProps(accessRaw) : new Map<string, string>();
      const readAuth = accessProps.has('read') ? accessRequiresAuth(accessProps.get('read')) : isAuth;
      const createAuth = accessProps.has('create') ? accessRequiresAuth(accessProps.get('create')) : isAuth;
      const updateAuth = accessProps.has('update') ? accessRequiresAuth(accessProps.get('update')) : isAuth;
      const deleteAuth = accessProps.has('delete') ? accessRequiresAuth(accessProps.get('delete')) : isAuth;

      const parsedFields = parsePayloadFields(props.get('fields'));
      const createProperties: Record<string, JsonSchema> = isUpload
        ? { file: { type: 'string', format: 'binary' }, ...parsedFields.properties }
        : parsedFields.properties;
      const createSchema: JsonSchema | undefined = Object.keys(createProperties).length > 0
        ? {
            type: 'object',
            properties: createProperties,
            ...(parsedFields.required.length > 0 ? { required: parsedFields.required } : {}),
          }
        : undefined;
      const patchSchema: JsonSchema | undefined = Object.keys(createProperties).length > 0
        ? { type: 'object', properties: createProperties }
        : undefined;
      const contentType = isUpload ? 'multipart/form-data' : 'application/json';

      const basePath = `${apiPrefix}/${slug}`;
      endpoints.push({
        path: basePath,
        methods: ['GET', 'POST'],
        fileType: 'rest',
        sourceFile,
        router: 'app',
        methodsMetadata: {
          GET: buildMeta({ auth: readAuth, status: 200 }),
          POST: buildMeta({ auth: createAuth, bodySchema: createSchema, contentType, status: 201 }),
        },
      });

      endpoints.push({
        path: `${basePath}/:id`,
        methods: ['GET', 'PATCH', 'DELETE'],
        fileType: 'rest',
        sourceFile,
        router: 'app',
        methodsMetadata: {
          GET: buildMeta({ auth: readAuth, status: 200 }),
          PATCH: buildMeta({ auth: updateAuth, bodySchema: patchSchema, contentType, status: 200 }),
          DELETE: buildMeta({ auth: deleteAuth, status: 200 }),
        },
      });

      if (isAuth) {
        endpoints.push(
          {
            path: `${basePath}/login`,
            methods: ['POST'],
            fileType: 'rest',
            sourceFile,
            router: 'app',
            methodsMetadata: {
              POST: buildMeta({
                bodySchema: {
                  type: 'object',
                  properties: {
                    email: { type: 'string', format: 'email' },
                    password: { type: 'string' },
                  },
                  required: ['email', 'password'],
                },
                status: 200,
              }),
            },
          },
          {
            path: `${basePath}/logout`,
            methods: ['POST'],
            fileType: 'rest',
            sourceFile,
            router: 'app',
            methodsMetadata: { POST: buildMeta({ auth: true, status: 200 }) },
          },
          {
            path: `${basePath}/me`,
            methods: ['GET'],
            fileType: 'rest',
            sourceFile,
            router: 'app',
            methodsMetadata: { GET: buildMeta({ auth: true, status: 200 }) },
          },
          {
            path: `${basePath}/refresh-token`,
            methods: ['POST'],
            fileType: 'rest',
            sourceFile,
            router: 'app',
            methodsMetadata: { POST: buildMeta({ auth: true, status: 200 }) },
          },
        );
      }
      await appendCustomEndpoints(endpoints, props.get('endpoints'), basePath, resolved.filePath, cwd, loader);
    }
  }

  const globalsRaw = rootProps.get('globals')?.trim();
  if (globalsRaw?.startsWith('[') && findMatching(globalsRaw, 0) === globalsRaw.length - 1) {
    for (const entry of splitTopLevel(globalsRaw.slice(1, -1))) {
      const resolved = await resolveObjectEntry(entry, configAbs, loader);
      if (!resolved) continue;
      const props = objectLiteralProps(resolved.objectText);
      const slug = parseStringLiteral(props.get('slug') ?? '');
      if (!slug) continue;

      const sourceFile = path.relative(cwd, resolved.filePath).replace(/\\/g, '/');
      const accessRaw = props.get('access')?.trim();
      const accessProps = accessRaw?.startsWith('{') ? objectLiteralProps(accessRaw) : new Map<string, string>();
      const readAuth = accessProps.has('read') ? accessRequiresAuth(accessProps.get('read')) : false;
      const updateAuth = accessProps.has('update') ? accessRequiresAuth(accessProps.get('update')) : false;
      const parsedFields = parsePayloadFields(props.get('fields'));
      const globalSchema: JsonSchema | undefined = Object.keys(parsedFields.properties).length > 0
        ? { type: 'object', properties: parsedFields.properties }
        : undefined;

      endpoints.push({
        path: `${apiPrefix}/globals/${slug}`,
        methods: ['GET', 'POST'],
        fileType: 'rest',
        sourceFile,
        router: 'app',
        methodsMetadata: {
          GET: buildMeta({ auth: readAuth, status: 200 }),
          POST: buildMeta({ auth: updateAuth, bodySchema: globalSchema, status: 200 }),
        },
      });
    }
  }

  await appendCustomEndpoints(endpoints, rootProps.get('endpoints'), apiPrefix, configAbs, cwd, loader);

  return endpoints;
}
