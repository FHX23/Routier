import type { AuthRequirement, GraphQLArgument, JsonSchema } from './types.js';

/**
 * Comparador estático de contratos OpenAPI 3 generados por Routier (o estándar).
 * Distingue cambios que rompen clientes existentes (breaking) de adiciones compatibles
 * (non-breaking), aplicando contravarianza en requests y covarianza en respuestas 2xx.
 */

export type DiffSeverity = 'breaking' | 'non-breaking';

export type DiffKind =
  | 'endpoint-added'
  | 'endpoint-removed'
  | 'auth-changed'
  | 'query-param-added'
  | 'query-param-removed'
  | 'query-param-changed'
  | 'header-added'
  | 'header-removed'
  | 'request-body-added'
  | 'request-body-removed'
  | 'request-field-added'
  | 'request-field-removed'
  | 'request-field-changed'
  | 'response-status-added'
  | 'response-status-removed'
  | 'response-field-added'
  | 'response-field-removed'
  | 'response-field-changed'
  | 'graphql-operation-added'
  | 'graphql-operation-removed'
  | 'graphql-argument-changed';

export interface ApiChange {
  severity: DiffSeverity;
  kind: DiffKind;
  target: string;
  message: string;
}

export interface ApiDiffSummary {
  breaking: number;
  nonBreaking: number;
  total: number;
}

export interface ApiDiffResult {
  hasChanges: boolean;
  hasBreakingChanges: boolean;
  summary: ApiDiffSummary;
  changes: ApiChange[];
}

const HTTP_VERBS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const;
const MAX_SCHEMA_DEPTH = 5;

interface OperationEntry {
  method: string;
  displayPath: string;
  pathItem: any;
  operation: any;
}

interface AuthState {
  id: string;
  label: string;
  strict: boolean;
}

function canonicalPath(openapiPath: string): string {
  return openapiPath.replace(/\{[^}]+\}/g, '{}');
}

function readAuth(security: any[] | undefined, schemes: Record<string, any>): AuthRequirement | undefined {
  const requirements = security ?? [];
  const optional = requirements.some((req) => Object.keys(req).length === 0);
  for (const req of requirements) {
    for (const name of Object.keys(req)) {
      const scheme = schemes[name];
      if (!scheme) continue;
      if (scheme.type === 'http' && scheme.scheme === 'bearer') {
        return optional ? { type: 'bearer', optional: true } : { type: 'bearer' };
      }
      if (scheme.type === 'apiKey' && scheme.in === 'cookie') {
        return { type: 'session', cookie: String(scheme.name) };
      }
    }
  }
  return undefined;
}

function authStateOf(security: any[] | undefined, schemes: Record<string, any>): AuthState {
  const auth = readAuth(security, schemes);
  if (!auth) return { id: 'none', label: 'public', strict: false };
  if (auth.type === 'bearer' && auth.optional) return { id: 'bearer:optional', label: 'optional bearer', strict: false };
  if (auth.type === 'bearer') return { id: 'bearer:required', label: 'bearer', strict: true };
  return { id: `cookie:${auth.cookie}`, label: `cookie (${auth.cookie})`, strict: true };
}

function collectRestOperations(openapi: any): Map<string, OperationEntry> {
  const map = new Map<string, OperationEntry>();
  for (const [openapiPath, pathItem] of Object.entries<any>(openapi?.paths ?? {})) {
    if (!pathItem || pathItem['x-routier-graphql-endpoint']) continue;
    const normPath = canonicalPath(openapiPath);
    for (const verb of HTTP_VERBS) {
      const operation = pathItem[verb];
      if (!operation) continue;
      const method = verb.toUpperCase();
      map.set(`${method} ${normPath}`, { method, displayPath: openapiPath, pathItem, operation });
    }
  }
  return map;
}

function parametersByLocation(entry: OperationEntry, location: 'query' | 'header'): Map<string, any> {
  const combined = [...(entry.pathItem.parameters ?? []), ...(entry.operation.parameters ?? [])];
  const map = new Map<string, any>();
  for (const param of combined) {
    if (param?.in === location && typeof param.name === 'string') {
      map.set(param.name, param);
    }
  }
  return map;
}

function diffAuth(target: string, baseAuth: AuthState, headAuth: AuthState, changes: ApiChange[]) {
  if (baseAuth.id === headAuth.id) return;
  if (!baseAuth.strict && headAuth.strict) {
    changes.push({
      severity: 'breaking',
      kind: 'auth-changed',
      target,
      message: `Authentication is now required (${headAuth.label})`,
    });
  } else if (baseAuth.strict && !headAuth.strict) {
    changes.push({
      severity: 'non-breaking',
      kind: 'auth-changed',
      target,
      message: `Authentication relaxed from ${baseAuth.label} to ${headAuth.label}`,
    });
  } else {
    changes.push({
      severity: 'breaking',
      kind: 'auth-changed',
      target,
      message: `Authentication changed from ${baseAuth.label} to ${headAuth.label}`,
    });
  }
}

function isCompatibleRequestType(baseType: string | undefined, headType: string | undefined): { changed: boolean; breaking: boolean } {
  if (!baseType || !headType || baseType === headType) return { changed: false, breaking: false };
  // Un parámetro que antes exigía integer y ahora acepta cualquier number amplía el contrato.
  if (baseType === 'integer' && headType === 'number') return { changed: true, breaking: false };
  return { changed: true, breaking: true };
}

function isCompatibleResponseType(baseType: string | undefined, headType: string | undefined): { changed: boolean; breaking: boolean } {
  if (!baseType || !headType || baseType === headType) return { changed: false, breaking: false };
  // En una respuesta, refinar `number` a `integer` mantiene compatibilidad para consumidores de números.
  if (baseType === 'number' && headType === 'integer') return { changed: true, breaking: false };
  return { changed: true, breaking: true };
}

function diffEnums(
  target: string,
  label: string,
  kind: DiffKind,
  baseSchema: JsonSchema,
  headSchema: JsonSchema,
  mode: 'request' | 'response',
  changes: ApiChange[],
) {
  const baseEnum = Array.isArray(baseSchema.enum) ? baseSchema.enum.map(String) : null;
  const headEnum = Array.isArray(headSchema.enum) ? headSchema.enum.map(String) : null;

  if (!baseEnum && headEnum) {
    changes.push({
      severity: mode === 'request' ? 'breaking' : 'non-breaking',
      kind,
      target,
      message: `${label} restricted to enum [${headEnum.join(', ')}]`,
    });
    return;
  }
  if (baseEnum && !headEnum) {
    changes.push({
      severity: mode === 'request' ? 'non-breaking' : 'breaking',
      kind,
      target,
      message: `${label} is no longer restricted to enum values`,
    });
    return;
  }
  if (baseEnum && headEnum) {
    const removed = baseEnum.filter((val) => !headEnum.includes(val));
    const added = headEnum.filter((val) => !baseEnum.includes(val));
    if (removed.length > 0) {
      changes.push({
        severity: mode === 'request' ? 'breaking' : 'non-breaking',
        kind,
        target,
        message: `Removed allowed value(s) from ${label}: ${removed.join(', ')}`,
      });
    }
    if (added.length > 0) {
      changes.push({
        severity: mode === 'request' ? 'non-breaking' : 'breaking',
        kind,
        target,
        message: `Added allowed value(s) to ${label}: ${added.join(', ')}`,
      });
    }
  }
}

function diffParameters(target: string, baseEntry: OperationEntry, headEntry: OperationEntry, changes: ApiChange[]) {
  const baseQuery = parametersByLocation(baseEntry, 'query');
  const headQuery = parametersByLocation(headEntry, 'query');

  for (const [name, headParam] of headQuery) {
    const baseParam = baseQuery.get(name);
    const headReq = Boolean(headParam.required) && headParam.schema?.default === undefined;
    if (!baseParam) {
      changes.push({
        severity: headReq ? 'breaking' : 'non-breaking',
        kind: 'query-param-added',
        target,
        message: `Added ${headReq ? 'required' : 'optional'} query parameter \`${name}\``,
      });
      continue;
    }
    const baseReq = Boolean(baseParam.required) && baseParam.schema?.default === undefined;
    if (!baseReq && headReq) {
      changes.push({ severity: 'breaking', kind: 'query-param-changed', target, message: `Query parameter \`${name}\` became required` });
    } else if (baseReq && !headReq) {
      changes.push({ severity: 'non-breaking', kind: 'query-param-changed', target, message: `Query parameter \`${name}\` became optional` });
    }

    const baseSchema: JsonSchema = baseParam.schema ?? {};
    const headSchema: JsonSchema = headParam.schema ?? {};
    const typeCheck = isCompatibleRequestType(baseSchema.type, headSchema.type);
    if (typeCheck.changed) {
      changes.push({
        severity: typeCheck.breaking ? 'breaking' : 'non-breaking',
        kind: 'query-param-changed',
        target,
        message: `Query parameter \`${name}\` type changed from \`${baseSchema.type}\` to \`${headSchema.type}\``,
      });
    }
    diffEnums(target, `query parameter \`${name}\``, 'query-param-changed', baseSchema, headSchema, 'request', changes);
  }

  for (const name of baseQuery.keys()) {
    if (!headQuery.has(name)) {
      changes.push({
        severity: 'non-breaking',
        kind: 'query-param-removed',
        target,
        message: `Removed query parameter \`${name}\``,
      });
    }
  }

  const baseHeaders = parametersByLocation(baseEntry, 'header');
  const headHeaders = parametersByLocation(headEntry, 'header');
  for (const [name, headHeader] of headHeaders) {
    if (!baseHeaders.has(name)) {
      const required = Boolean(headHeader.required);
      changes.push({
        severity: required ? 'breaking' : 'non-breaking',
        kind: 'header-added',
        target,
        message: `Added ${required ? 'required' : 'optional'} header \`${name}\``,
      });
    }
  }
  for (const name of baseHeaders.keys()) {
    if (!headHeaders.has(name)) {
      changes.push({ severity: 'non-breaking', kind: 'header-removed', target, message: `Removed header \`${name}\`` });
    }
  }
}

function diffSchemas(
  target: string,
  baseSchema: JsonSchema | undefined,
  headSchema: JsonSchema | undefined,
  mode: 'request' | 'response',
  statusLabel: string,
  prefix: string,
  depth: number,
  changes: ApiChange[],
) {
  if (!baseSchema || !headSchema || depth > MAX_SCHEMA_DEPTH) return;

  const changedKind: DiffKind = mode === 'request' ? 'request-field-changed' : 'response-field-changed';
  const addedKind: DiffKind = mode === 'request' ? 'request-field-added' : 'response-field-added';
  const removedKind: DiffKind = mode === 'request' ? 'request-field-removed' : 'response-field-removed';
  const suffix = statusLabel ? ` (${statusLabel})` : '';
  const fieldLabel = prefix ? `${mode} field \`${prefix}\`${suffix}` : `${mode} body${suffix}`;

  const typeCheck = mode === 'request'
    ? isCompatibleRequestType(baseSchema.type, headSchema.type)
    : isCompatibleResponseType(baseSchema.type, headSchema.type);

  if (typeCheck.changed) {
    changes.push({
      severity: typeCheck.breaking ? 'breaking' : 'non-breaking',
      kind: changedKind,
      target,
      message: `Changed ${fieldLabel} type from \`${baseSchema.type}\` to \`${headSchema.type}\``,
    });
    return;
  }

  diffEnums(target, fieldLabel, changedKind, baseSchema, headSchema, mode, changes);

  if (baseSchema.type === 'array' && headSchema.type === 'array' && baseSchema.items && headSchema.items) {
    diffSchemas(target, baseSchema.items, headSchema.items, mode, statusLabel, `${prefix}[]`, depth + 1, changes);
    return;
  }

  const baseProps = baseSchema.properties;
  const headProps = headSchema.properties;
  if (!baseProps || !headProps) return;

  const baseReq = new Set(baseSchema.required ?? []);
  const headReq = new Set(headSchema.required ?? []);

  for (const [key, headProp] of Object.entries(headProps)) {
    const fieldPath = prefix ? `${prefix}.${key}` : key;
    const baseProp = baseProps[key];
    const isHeadReq = headReq.has(key) && headProp.default === undefined;

    if (!baseProp) {
      if (mode === 'request') {
        changes.push({
          severity: isHeadReq ? 'breaking' : 'non-breaking',
          kind: addedKind,
          target,
          message: `Added ${isHeadReq ? 'required' : 'optional'} request field \`${fieldPath}\``,
        });
      } else {
        changes.push({
          severity: 'non-breaking',
          kind: addedKind,
          target,
          message: `Added response field \`${fieldPath}\`${suffix}`,
        });
      }
      continue;
    }

    const isBaseReq = baseReq.has(key) && baseProp.default === undefined;
    if (mode === 'request') {
      if (!isBaseReq && isHeadReq) {
        changes.push({ severity: 'breaking', kind: changedKind, target, message: `Request field \`${fieldPath}\` became required` });
      } else if (isBaseReq && !isHeadReq) {
        changes.push({ severity: 'non-breaking', kind: changedKind, target, message: `Request field \`${fieldPath}\` became optional` });
      }
    } else {
      if (baseReq.has(key) && !headReq.has(key)) {
        changes.push({ severity: 'breaking', kind: changedKind, target, message: `Response field \`${fieldPath}\`${suffix} became optional` });
      } else if (!baseReq.has(key) && headReq.has(key)) {
        changes.push({ severity: 'non-breaking', kind: changedKind, target, message: `Response field \`${fieldPath}\`${suffix} became required` });
      }
      if (!baseProp.nullable && headProp.nullable) {
        changes.push({ severity: 'breaking', kind: changedKind, target, message: `Response field \`${fieldPath}\`${suffix} became nullable` });
      }
    }

    diffSchemas(target, baseProp, headProp, mode, statusLabel, fieldPath, depth + 1, changes);
  }

  for (const key of Object.keys(baseProps)) {
    if (!(key in headProps)) {
      const fieldPath = prefix ? `${prefix}.${key}` : key;
      changes.push({
        severity: 'breaking',
        kind: removedKind,
        target,
        message: mode === 'request'
          ? `Removed request field \`${fieldPath}\``
          : `Removed response field \`${fieldPath}\`${suffix}`,
      });
    }
  }
}

function diffRequestBody(target: string, baseOp: any, headOp: any, changes: ApiChange[]) {
  const baseContent = baseOp.requestBody?.content ?? {};
  const headContent = headOp.requestBody?.content ?? {};
  const baseType = Object.keys(baseContent)[0];
  const headType = Object.keys(headContent)[0];

  if (!baseType && headType) {
    const required = headOp.requestBody?.required !== false;
    changes.push({
      severity: required ? 'breaking' : 'non-breaking',
      kind: 'request-body-added',
      target,
      message: `Added ${required ? 'required' : 'optional'} request body (\`${headType}\`)`,
    });
    return;
  }
  if (baseType && !headType) {
    changes.push({ severity: 'breaking', kind: 'request-body-removed', target, message: 'Removed request body' });
    return;
  }
  if (!baseType || !headType) return;

  if (baseType !== headType) {
    changes.push({
      severity: 'breaking',
      kind: 'request-field-changed',
      target,
      message: `Request body content type changed from \`${baseType}\` to \`${headType}\``,
    });
    return;
  }

  diffSchemas(target, baseContent[baseType]?.schema, headContent[headType]?.schema, 'request', '', '', 0, changes);
}

function diffResponses(target: string, baseOp: any, headOp: any, changes: ApiChange[]) {
  const baseResponses = baseOp.responses ?? {};
  const headResponses = headOp.responses ?? {};

  for (const [code, headResp] of Object.entries<any>(headResponses)) {
    if (code === '401' && !headResp?.content) continue;
    const baseResp = baseResponses[code];
    if (!baseResp) {
      changes.push({
        severity: 'non-breaking',
        kind: 'response-status-added',
        target,
        message: `Added \`${code}\` response`,
      });
      continue;
    }
    const baseSchema: JsonSchema | undefined = baseResp?.content?.['application/json']?.schema;
    const headSchema: JsonSchema | undefined = headResp?.content?.['application/json']?.schema;
    if (code.startsWith('2') && baseSchema && headSchema) {
      diffSchemas(target, baseSchema, headSchema, 'response', code, '', 0, changes);
    } else if (code.startsWith('2') && baseSchema && !headSchema) {
      changes.push({
        severity: 'breaking',
        kind: 'response-field-removed',
        target,
        message: `Removed JSON response body schema for status \`${code}\``,
      });
    }
  }

  for (const [code, baseResp] of Object.entries<any>(baseResponses)) {
    if (code === '401' && !baseResp?.content) continue;
    if (!(code in headResponses) && code.startsWith('2')) {
      changes.push({
        severity: 'breaking',
        kind: 'response-status-removed',
        target,
        message: `Removed \`${code}\` success response`,
      });
    }
  }
}

interface GraphQLSnapshot {
  path: string | null;
  pathItem: any | null;
  operations: Map<string, { type: 'query' | 'mutation'; name: string; arguments: GraphQLArgument[]; auth?: AuthRequirement }>;
}

function authStateFromRequirement(auth?: AuthRequirement): AuthState {
  if (!auth) return { id: 'none', strict: false, label: 'none' };
  if (auth.type === 'bearer') {
    return auth.optional
      ? { id: 'bearer:optional', strict: false, label: 'optional bearer' }
      : { id: 'bearer', strict: true, label: 'bearer' };
  }
  return { id: `session:${auth.cookie}`, strict: true, label: `session (${auth.cookie})` };
}

function collectGraphQL(openapi: any): GraphQLSnapshot {
  const operations = new Map<string, { type: 'query' | 'mutation'; name: string; arguments: GraphQLArgument[]; auth?: AuthRequirement }>();
  let foundPath: string | null = null;
  let foundItem: any | null = null;

  for (const [openapiPath, pathItem] of Object.entries<any>(openapi?.paths ?? {})) {
    if (!pathItem?.['x-routier-graphql-endpoint']) continue;
    foundPath = openapiPath;
    foundItem = pathItem;
    for (const op of pathItem.post?.['x-routier-graphql-operations'] ?? []) {
      operations.set(`${op.type}:${op.name}`, {
        type: op.type,
        name: op.name,
        arguments: op.arguments ?? [],
        ...(op.auth ? { auth: op.auth as AuthRequirement } : {}),
      });
    }
  }
  return { path: foundPath, pathItem: foundItem, operations };
}

function diffGraphQL(baseOpenAPI: any, headOpenAPI: any, changes: ApiChange[]) {
  const baseGql = collectGraphQL(baseOpenAPI);
  const headGql = collectGraphQL(headOpenAPI);

  if (baseGql.pathItem?.post && headGql.pathItem?.post) {
    diffAuth(
      `GraphQL ${headGql.path ?? '/graphql'}`,
      authStateOf(baseGql.pathItem.post.security, baseOpenAPI?.components?.securitySchemes ?? {}),
      authStateOf(headGql.pathItem.post.security, headOpenAPI?.components?.securitySchemes ?? {}),
      changes,
    );
  }

  for (const [key, headOp] of headGql.operations) {
    const target = `${headOp.type} ${headOp.name}`;
    const baseOp = baseGql.operations.get(key);
    if (!baseOp) {
      changes.push({
        severity: 'non-breaking',
        kind: 'graphql-operation-added',
        target,
        message: `Added GraphQL ${headOp.type} \`${headOp.name}\``,
      });
      continue;
    }

    diffAuth(
      target,
      authStateFromRequirement(baseOp.auth),
      authStateFromRequirement(headOp.auth),
      changes,
    );

    const baseArgs = new Map(baseOp.arguments.map((arg) => [arg.name, arg]));
    const headArgs = new Map(headOp.arguments.map((arg) => [arg.name, arg]));

    for (const [argName, headArg] of headArgs) {
      const baseArg = baseArgs.get(argName);
      if (!baseArg) {
        changes.push({
          severity: headArg.required ? 'breaking' : 'non-breaking',
          kind: 'graphql-argument-changed',
          target,
          message: `Added ${headArg.required ? 'required' : 'optional'} argument \`$${argName}: ${headArg.type}\``,
        });
        continue;
      }
      const baseNamed = baseArg.type.replace(/!/g, '');
      const headNamed = headArg.type.replace(/!/g, '');
      if (baseNamed !== headNamed) {
        changes.push({
          severity: 'breaking',
          kind: 'graphql-argument-changed',
          target,
          message: `Argument \`$${argName}\` type changed from \`${baseArg.type}\` to \`${headArg.type}\``,
        });
      } else if (!baseArg.required && headArg.required) {
        changes.push({
          severity: 'breaking',
          kind: 'graphql-argument-changed',
          target,
          message: `Argument \`$${argName}\` became required (\`${headArg.type}\`)`,
        });
      } else if (baseArg.required && !headArg.required) {
        changes.push({
          severity: 'non-breaking',
          kind: 'graphql-argument-changed',
          target,
          message: `Argument \`$${argName}\` became optional (\`${headArg.type}\`)`,
        });
      }
    }

    for (const argName of baseArgs.keys()) {
      if (!headArgs.has(argName)) {
        changes.push({
          severity: 'breaking',
          kind: 'graphql-argument-changed',
          target,
          message: `Removed argument \`$${argName}\``,
        });
      }
    }
  }

  for (const [key, baseOp] of baseGql.operations) {
    if (!headGql.operations.has(key)) {
      changes.push({
        severity: 'breaking',
        kind: 'graphql-operation-removed',
        target: `${baseOp.type} ${baseOp.name}`,
        message: `Removed GraphQL ${baseOp.type} \`${baseOp.name}\``,
      });
    }
  }
}

/** Compara un documento OpenAPI base contra uno nuevo y clasifica todos los cambios de contrato. */
export function diffOpenAPI(baseOpenAPI: any, headOpenAPI: any): ApiDiffResult {
  const changes: ApiChange[] = [];
  const baseOps = collectRestOperations(baseOpenAPI);
  const headOps = collectRestOperations(headOpenAPI);
  const baseSchemes = baseOpenAPI?.components?.securitySchemes ?? {};
  const headSchemes = headOpenAPI?.components?.securitySchemes ?? {};

  for (const [key, headEntry] of headOps) {
    const target = `${headEntry.method} ${headEntry.displayPath}`;
    const baseEntry = baseOps.get(key);
    if (!baseEntry) {
      changes.push({
        severity: 'non-breaking',
        kind: 'endpoint-added',
        target,
        message: `Added endpoint \`${target}\``,
      });
      continue;
    }

    diffAuth(
      target,
      authStateOf(baseEntry.operation.security, baseSchemes),
      authStateOf(headEntry.operation.security, headSchemes),
      changes,
    );
    diffParameters(target, baseEntry, headEntry, changes);
    diffRequestBody(target, baseEntry.operation, headEntry.operation, changes);
    diffResponses(target, baseEntry.operation, headEntry.operation, changes);
  }

  for (const [key, baseEntry] of baseOps) {
    if (!headOps.has(key)) {
      const target = `${baseEntry.method} ${baseEntry.displayPath}`;
      changes.push({
        severity: 'breaking',
        kind: 'endpoint-removed',
        target,
        message: `Removed endpoint \`${target}\``,
      });
    }
  }

  diffGraphQL(baseOpenAPI, headOpenAPI, changes);

  changes.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'breaking' ? -1 : 1;
    return a.target.localeCompare(b.target) || a.message.localeCompare(b.message);
  });

  const breaking = changes.filter((change) => change.severity === 'breaking').length;
  const nonBreaking = changes.length - breaking;

  return {
    hasChanges: changes.length > 0,
    hasBreakingChanges: breaking > 0,
    summary: { breaking, nonBreaking, total: changes.length },
    changes,
  };
}

/** Formatea un `ApiDiffResult` en Markdown listo para comentarios de Pull Request o `$GITHUB_STEP_SUMMARY`. */
export function formatDiffMarkdown(diff: ApiDiffResult): string {
  const lines: string[] = ['## Routier API Diff', ''];
  if (!diff.hasChanges) {
    lines.push('No API contract changes detected.');
    return `${lines.join('\n')}\n`;
  }

  lines.push(`**Summary:** ${diff.summary.breaking} breaking, ${diff.summary.nonBreaking} non-breaking (${diff.summary.total} total)`);
  lines.push('');

  const breaking = diff.changes.filter((change) => change.severity === 'breaking');
  const nonBreaking = diff.changes.filter((change) => change.severity === 'non-breaking');

  if (breaking.length > 0) {
    lines.push(`### Breaking Changes (${breaking.length})`, '');
    for (const item of breaking) {
      lines.push(`- **${item.target}** — ${item.message}`);
    }
    lines.push('');
  }

  if (nonBreaking.length > 0) {
    lines.push(`### Non-Breaking Changes (${nonBreaking.length})`, '');
    for (const item of nonBreaking) {
      lines.push(`- **${item.target}** — ${item.message}`);
    }
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}
