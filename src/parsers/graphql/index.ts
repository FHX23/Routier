import fg from 'fast-glob';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  parse,
  type DefinitionNode,
  type FieldDefinitionNode,
  type InputObjectTypeDefinitionNode,
  type InputObjectTypeExtensionNode,
  type InputValueDefinitionNode,
  type ObjectTypeDefinitionNode,
  type ObjectTypeExtensionNode,
  type TypeNode,
} from 'graphql';
import { DEFAULT_IGNORE } from '../next/index.js';
import { SOURCE_IGNORE } from '../express/index.js';
import { AuthDetector } from '../shared/auth.js';
import { findFunction, findMatching, parseImports, resolveExportedLocal } from '../shared/code.js';
import { exampleFromSchema } from '../shared/examples.js';
import { SourceLoader } from '../shared/source.js';
import type { AuthRequirement, GraphQLOperation } from '../../types.js';

interface GraphQLScanOptions {
  cwd: string;
  schemaPath?: string;
  exclude?: string[];
}


interface GraphQLScanResult {
  operations: GraphQLOperation[];
  warnings: string[];
}

interface SchemaCandidate {
  sourceFile: string;
  sdl: string;
}

export async function scanGraphQLSchema(options: GraphQLScanOptions): Promise<GraphQLScanResult> {
  const warnings: string[] = [];
  const loader = new SourceLoader(options.cwd);
  const { candidates, tsFiles } = await findSchemaCandidates(options, warnings, loader);
  const operations: GraphQLOperation[] = [];

  const parsedCandidates: { sourceFile: string; definitions: readonly DefinitionNode[] }[] = [];
  const globalDefinitions: DefinitionNode[] = [];

  for (const candidate of candidates) {
    try {
      const document = parse(candidate.sdl);
      parsedCandidates.push({ sourceFile: candidate.sourceFile, definitions: document.definitions });
      globalDefinitions.push(...document.definitions);
    } catch (error) {
      warnings.push(`Could not parse GraphQL schema in ${candidate.sourceFile}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const roots = rootTypeNames(globalDefinitions);
  for (const candidate of parsedCandidates) {
    operations.push(...extractOperations(candidate.definitions, globalDefinitions, candidate.sourceFile, roots));
  }

  if (operations.length > 0) {
    await attachResolverAuth(operations, tsFiles, loader, options.cwd, roots);
  }

  return { operations, warnings };
}

async function findSchemaCandidates(
  options: GraphQLScanOptions,
  warnings: string[],
  loader: SourceLoader,
): Promise<{ candidates: SchemaCandidate[]; tsFiles: string[] }> {
  const codeIgnore = [...SOURCE_IGNORE, ...(options.exclude ?? [])];
  if (options.schemaPath) {
    const absolutePath = path.resolve(options.cwd, options.schemaPath);
    const tsFiles = await fg(['**/*.{ts,tsx,js,jsx}'], { cwd: options.cwd, absolute: true, ignore: codeIgnore });
    return {
      candidates: [{ sourceFile: path.relative(options.cwd, absolutePath).replace(/\\/g, '/'), sdl: await readFile(absolutePath, 'utf-8') }],
      tsFiles,
    };
  }

  const ignore = [...DEFAULT_IGNORE, ...(options.exclude ?? [])];

  const [schemaFiles, tsFiles] = await Promise.all([
    fg(['**/*.{graphql,gql}'], {
      cwd: options.cwd,
      absolute: true,
      ignore,
    }),
    fg(['**/*.{ts,tsx,js,jsx}'], {
      cwd: options.cwd,
      absolute: true,
      ignore: codeIgnore,
    })
  ]);

  const candidates: SchemaCandidate[] = [];

  for (const file of schemaFiles) {
    candidates.push({
      sourceFile: path.relative(options.cwd, file).replace(/\\/g, '/'),
      sdl: await readFile(file, 'utf-8'),
    });
  }

  for (const file of tsFiles) {
    // SourceLoader descarta comentarios JS/TS sin alterar los template literals `gql` ni sus `${...}`.
    const content = await loader.load(file);
    if (!content) continue;
    const sourceFile = path.relative(options.cwd, file).replace(/\\/g, '/');
    const extracted = extractStaticSdlFromCode(content, sourceFile, warnings);
    candidates.push(...extracted.map((sdl) => ({ sourceFile, sdl })));
  }

  return { candidates, tsFiles };
}

function extractStaticSdlFromCode(content: string, sourceFile: string, warnings: string[]): string[] {
  const schemas: string[] = [];
  const patterns = [
    /\bgql\s*`([\s\S]*?)`/g,
    /\btypeDefs\s*=\s*`([\s\S]*?)`/g,
    /\btypeDefs\s*:\s*`([\s\S]*?)`/g,
  ];

  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      const sdl = match[1] ?? '';
      if (sdl.includes('${')) {
        warnings.push(`Skipped dynamic GraphQL schema in ${sourceFile}.`);
        continue;
      }
      schemas.push(sdl);
    }
  }

  return schemas;
}

type ObjectLike = ObjectTypeDefinitionNode | ObjectTypeExtensionNode;
type InputObjectLike = InputObjectTypeDefinitionNode | InputObjectTypeExtensionNode;

function isObjectLike(definition: DefinitionNode): definition is ObjectLike {
  return definition.kind === 'ObjectTypeDefinition' || definition.kind === 'ObjectTypeExtension';
}

/** Nombres de los tipos raíz, respetando `schema { query: RootQuery }`. */
function rootTypeNames(definitions: readonly DefinitionNode[]) {
  const roots = { query: 'Query', mutation: 'Mutation' };
  for (const definition of definitions) {
    if (definition.kind !== 'SchemaDefinition' && definition.kind !== 'SchemaExtension') continue;
    for (const operation of definition.operationTypes ?? []) {
      if (operation.operation === 'query') roots.query = operation.type.name.value;
      if (operation.operation === 'mutation') roots.mutation = operation.type.name.value;
    }
  }
  return roots;
}

function extractOperations(
  definitions: readonly DefinitionNode[],
  globalDefinitions: readonly DefinitionNode[],
  sourceFile: string,
  roots: { query: string; mutation: string },
): GraphQLOperation[] {
  const objectTypes = definitions.filter(isObjectLike);
  const fieldsOf = (name: string) => objectTypes
    .filter((type) => type.name.value === name)
    .flatMap((type) => type.fields ?? []);

  return [
    ...fieldsToOperations('query', fieldsOf(roots.query), globalDefinitions, sourceFile),
    ...fieldsToOperations('mutation', fieldsOf(roots.mutation), globalDefinitions, sourceFile),
  ];
}

function fieldsToOperations(
  operationType: 'query' | 'mutation',
  fields: readonly FieldDefinitionNode[],
  globalDefinitions: readonly DefinitionNode[],
  sourceFile: string,
): GraphQLOperation[] {
  return fields.map((field) => {
    const args = field.arguments?.map((argument) => ({
      name: argument.name.value,
      type: typeToString(argument.type),
      required: argument.type.kind === 'NonNullType',
    })) ?? [];
    const variables = Object.fromEntries(
      (field.arguments ?? []).map((argument) => [
        argument.name.value,
        sampleValueForType(argument.type, globalDefinitions, 0, argument.name.value),
      ]),
    );
    const variableDefinitions = args.length > 0
      ? `(${args.map((arg) => `$${arg.name}: ${arg.type}`).join(', ')})`
      : '';
    const fieldArguments = args.length > 0
      ? `(${args.map((arg) => `${arg.name}: $${arg.name}`).join(', ')})`
      : '';
    
    const returnTypeName = typeToString(field.type).replace(/[!\[\]]/g, '');
    const isScalar = isScalarType(returnTypeName) ||
      globalDefinitions.some((def) => def.kind === 'ScalarTypeDefinition' && def.name.value === returnTypeName);

    let selection = '';
    if (!isScalar) {
      const objFields = globalDefinitions
        .filter((def): def is ObjectLike => isObjectLike(def) && def.name.value === returnTypeName)
        .flatMap((def) => def.fields ?? []);
      const objType = objFields.length > 0 ? { fields: objFields } : undefined;

      if (objType) {
        const hasId = objType.fields?.some((f) => f.name.value === 'id');
        if (hasId) {
          selection = ' { id }';
        } else {
          const firstScalar = objType.fields?.find((f) => {
            const fieldTypeName = typeToString(f.type).replace(/[!\[\]]/g, '');
            return isScalarType(fieldTypeName) ||
              globalDefinitions.some((def) => def.kind === 'ScalarTypeDefinition' && def.name.value === fieldTypeName);
          });

          if (firstScalar) {
            selection = ` { ${firstScalar.name.value} }`;
          } else if (objType.fields && objType.fields.length > 0) {
            selection = ` { ${objType.fields[0].name.value} }`;
          }
        }
      } else {
        selection = ' { id }';
      }
    }

    const query = `${operationType} ${field.name.value}${variableDefinitions} { ${field.name.value}${fieldArguments}${selection} }`;

    return {
      type: operationType,
      name: field.name.value,
      arguments: args,
      variables,
      body: { query, variables },
      sourceFile,
    };
  });
}

function typeToString(type: TypeNode): string {
  if (type.kind === 'NonNullType') return `${typeToString(type.type)}!`;
  if (type.kind === 'ListType') return `[${typeToString(type.type)}]`;
  return type.name.value;
}

function sampleValueForType(type: TypeNode, definitions: readonly DefinitionNode[], depth = 0, fieldName?: string): unknown {
  if (type.kind === 'NonNullType') return sampleValueForType(type.type, definitions, depth, fieldName);
  if (type.kind === 'ListType') return [sampleValueForType(type.type, definitions, depth, fieldName)];

  const name = type.name.value;
  if (name === 'Int' || name === 'Float') return 0;
  if (name === 'Boolean') return true;
  if (name === 'ID') return 'id';
  if (name === 'String') return exampleFromSchema({ type: 'string' }, fieldName);
  // Scalars personalizados habituales (graphql-scalars, Prisma, etc.)
  if (/^(DateTime|Timestamp|ISODateTime|Instant)$/i.test(name)) return '2024-01-01T00:00:00.000Z';
  if (/^(Date|LocalDate)$/i.test(name)) return '2024-01-01';
  if (/^(Time|LocalTime)$/i.test(name)) return '12:00:00';
  if (/^(JSON|JSONObject|Json)$/.test(name)) return {};
  if (/^(UUID|GUID)$/i.test(name)) return '123e4567-e89b-12d3-a456-426614174000';
  if (/^(Email|EmailAddress)$/i.test(name)) return 'user@example.com';
  if (/^(URL|URI)$/i.test(name)) return 'https://example.com';
  if (/^(BigInt|Long|PositiveInt|NonNegativeInt)$/i.test(name)) return 1;
  if (/^(Decimal|Money|PositiveFloat)$/i.test(name)) return 1.5;

  const enumType = definitions.find((def) => def.kind === 'EnumTypeDefinition' && def.name.value === name);
  if (enumType && enumType.kind === 'EnumTypeDefinition') return enumType.values?.[0]?.name.value ?? 'string';

  if (depth < 4) {
    const inputFields = definitions
      .filter((def): def is InputObjectLike => (def.kind === 'InputObjectTypeDefinition' || def.kind === 'InputObjectTypeExtension') && def.name.value === name)
      .flatMap((def): readonly InputValueDefinitionNode[] => def.fields ?? []);
    if (inputFields.length > 0) {
      return Object.fromEntries(
        inputFields.map((field) => [field.name.value, sampleValueForType(field.type, definitions, depth + 1, field.name.value)]),
      );
    }
  }

  return 'string';
}

function isScalarType(type: string): boolean {
  const normalized = type.replace(/[!\[\]]/g, '');
  return ['String', 'Int', 'Float', 'Boolean', 'ID'].includes(normalized);
}

const AUTH_WRAPPER_NAME = /^(?:require|with|ensure|assert|check|is|protect|guard)(?:Auth|Authenticated|Session|Role|Roles|Permission|Permissions|Admin|User|Institution)/i;
const INLINE_AUTH_GUARD = /(?:!\s*(?:context|ctx|req)\s*\??\.\s*(?:user|session|auth|userId)\b|\b(?:context|ctx)\s*\.\s*(?:user|session)\s*===?\s*(?:null|undefined))/;

async function inferResolverEntryAuth(
  expr: string,
  filePath: string,
  fileCode: string,
  loader: SourceLoader,
  authDetector: AuthDetector,
): Promise<AuthRequirement | undefined> {
  const trimmed = expr.trim();
  const wrapper = /^(?:[\w$]+\s*\.\s*)?([\w$]+)\s*(?:<[^>]*>)?\s*\(/.exec(trimmed);
  if (wrapper && !/^(?:async|function)$/.test(wrapper[1])) {
    const fnName = wrapper[1];
    let targetFile = filePath;
    let targetCode = fileCode;
    let fn = findFunction(fileCode, fnName);

    if (!fn) {
      const binding = parseImports(fileCode).get(fnName);
      if (binding) {
        const resolved = loader.resolve(filePath, binding.specifier);
        const resolvedCode = resolved ? await loader.load(resolved) : null;
        if (resolved && resolvedCode) {
          targetFile = resolved;
          targetCode = resolvedCode;
          const exported = binding.imported === 'default'
            ? resolveExportedLocal(resolvedCode, 'default') ?? fnName
            : resolveExportedLocal(resolvedCode, binding.imported) ?? binding.imported;
          fn = findFunction(resolvedCode, exported);
        }
      }
    }

    const wrapperGuards = Boolean(
      AUTH_WRAPPER_NAME.test(fnName)
      || (fn && /\bthrow\b/.test(fn.body) && /UNAUTHENTICATED|FORBIDDEN|UNAUTHORIZED|!(?:context|ctx)\s*\??\.\s*(?:user|session|auth)/i.test(fn.body)),
    );
    if (wrapperGuards) {
      const session = await authDetector.sessionRequirement(targetCode, targetFile);
      return session ?? { type: 'bearer' };
    }
  }

  const directSession = await authDetector.sessionRequirement(trimmed, filePath);
  if (directSession) return directSession;

  if (INLINE_AUTH_GUARD.test(trimmed) && /\bthrow\b/.test(trimmed)) {
    const fileSession = await authDetector.sessionRequirement(fileCode, filePath);
    return fileSession ?? { type: 'bearer' };
  }
  return undefined;
}

/**
 * Extrae las entradas `opName: expr` / `async opName(...) {}` de un bloque `Query: { ... }`
 * respetando genéricos TS con comas (`requireAuth<{ id: string }, Result>(...)`).
 */
function resolverEntries(block: string): [string, string][] {
  const inner = block.trim().replace(/^\{/, '').replace(/\}$/, '');
  const parts: string[] = [];
  let depth = 0;
  let angle = 0;
  let current = '';

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '\'' || ch === '"' || ch === '`') {
      const start = i;
      for (i++; i < inner.length && inner[i] !== ch; i++) if (inner[i] === '\\') i++;
      current += inner.slice(start, i + 1);
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === '<' && inner[i + 1] !== '=' && inner[i + 1] !== '<') angle++;
    else if (depth === 0 && ch === '>' && angle > 0 && inner[i - 1] !== '=' && inner[i + 1] !== '=') angle--;

    if (ch === ',' && depth === 0 && angle === 0) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());

  const entries: [string, string][] = [];
  for (const part of parts) {
    const method = /^(?:async\s+)?([\w$]+)\s*\(/.exec(part);
    const colon = part.indexOf(':');
    if (method && (colon === -1 || part.indexOf('(') < colon)) {
      entries.push([method[1], `function ${part.slice(part.indexOf('('))}`]);
      continue;
    }
    if (colon === -1) continue;
    const key = part.slice(0, colon).trim().replace(/^['"`]|['"`]$/g, '');
    entries.push([key, part.slice(colon + 1).trim()]);
  }
  return entries;
}

/**
 * Busca mapas de resolvers (`Query: { ... }`, `Mutation: { ... }`) en el proyecto para inferir
 * autenticación por operación desde HOFs (`requireAuth`, `requireRole`) o guards en línea.
 */
async function attachResolverAuth(
  operations: GraphQLOperation[],
  tsFiles: string[],
  loader: SourceLoader,
  cwd: string,
  roots: { query: string; mutation: string },
): Promise<void> {
  const opByKey = new Map<string, GraphQLOperation>();
  for (const op of operations) opByKey.set(`${op.type}:${op.name}`, op);

  const authDetector = new AuthDetector(cwd, loader);
  const rootTargets: { rootName: string; opType: 'query' | 'mutation' }[] = [
    { rootName: roots.query, opType: 'query' },
    { rootName: roots.mutation, opType: 'mutation' },
  ];

  for (const file of tsFiles) {
    const code = await loader.load(file);
    if (!code) continue;
    if (!new RegExp(`\\b(?:${roots.query}|${roots.mutation})\\s*:\\s*\\{`).test(code)) continue;

    for (const { rootName, opType } of rootTargets) {
      const blockRe = new RegExp(`\\b${rootName.replace(/\$/g, '\\$')}\\s*:\\s*\\{`, 'g');
      for (const match of code.matchAll(blockRe)) {
        const open = match.index! + match[0].length - 1;
        const close = findMatching(code, open);
        if (close === -1) continue;
        for (const [name, expr] of resolverEntries(code.slice(open, close + 1))) {
          const op = opByKey.get(`${opType}:${name}`);
          if (!op || op.auth) continue;
          const auth = await inferResolverEntryAuth(expr, file, code, loader, authDetector);
          if (auth) op.auth = auth;
        }
      }
    }
  }
}
