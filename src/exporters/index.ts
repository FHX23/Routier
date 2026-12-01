import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { generateInsomniaExport } from './insomnia.js';
import { generatePostmanCollection } from './postman.js';
import { generateOpenAPI } from '../generators/openapi.js';
import type { ScanResult } from '../types.js';

export type ExportFormat = 'postman' | 'insomnia' | 'openapi' | 'all';
export type GroupBy = 'type' | 'method' | 'path' | 'none';
export type SortMode = 'alpha' | 'none';

interface WriteExportsOptions {
  cwd: string;
  outDir: string;
  format: ExportFormat;
  baseUrl: string;
  groupBy: GroupBy;
  sort: SortMode;
}

export async function writeExports(scan: ScanResult, options: WriteExportsOptions): Promise<string[]> {
  const outputDir = path.resolve(options.cwd, options.outDir);
  await mkdir(outputDir, { recursive: true });

  const writtenFiles: string[] = [];
  const formats = options.format === 'all' 
    ? (['postman', 'insomnia', 'openapi'] as const) 
    : [options.format];

  // Generar OpenAPI centralizado (fuente de verdad para el resto de formatos)
  const project = await readProjectInfo(options.cwd, scan);
  const openapiObj = generateOpenAPI(scan, { baseUrl: options.baseUrl, ...project });

  if (formats.includes('openapi')) {
    const file = path.join(outputDir, 'routier-openapi.json');
    await writeFile(file, `${JSON.stringify(openapiObj, null, 2)}\n`);
    writtenFiles.push(file);
  }

  if (formats.includes('postman')) {
    const file = path.join(outputDir, 'routier-postman.json');
    await writeFile(file, `${JSON.stringify(generatePostmanCollection(openapiObj, {
      baseUrl: options.baseUrl,
      groupBy: options.groupBy,
      sort: options.sort,
    }), null, 2)}\n`);
    writtenFiles.push(file);
  }

  if (formats.includes('insomnia')) {
    const file = path.join(outputDir, 'routier-insomnia.json');
    await writeFile(file, `${JSON.stringify(generateInsomniaExport(openapiObj, {
      baseUrl: options.baseUrl,
      groupBy: options.groupBy,
      sort: options.sort,
    }), null, 2)}\n`);
    writtenFiles.push(file);
  }

  return writtenFiles;
}

async function readPackageMeta(packageJsonPath: string): Promise<{ title?: string; version?: string }> {
  try {
    const pkg = JSON.parse(await readFile(packageJsonPath, 'utf-8'));
    return {
      title: typeof pkg.name === 'string' && pkg.name.trim() ? `${pkg.name.trim()} API` : undefined,
      version: typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Toma nombre y versión del `package.json` del proyecto analizado; en monorepos cuya raíz
 * no declara `name`/`version`, recurre al `package.json` del subproyecto que aporta las rutas.
 */
async function readProjectInfo(cwd: string, scan: ScanResult): Promise<{ title?: string; version?: string }> {
  const root = path.resolve(cwd);
  const meta = await readPackageMeta(path.join(root, 'package.json'));
  if (meta.title && meta.version) return meta;

  const candidateDirs: string[] = [];
  const seenDirs = new Set<string>();
  const sourceFiles = [
    ...scan.endpoints.map((endpoint) => endpoint.sourceFile),
    ...scan.graphqlOperations.map((op) => op.sourceFile),
  ];

  for (const sourceFile of sourceFiles) {
    let dir = path.dirname(path.resolve(root, sourceFile));
    while (dir !== root && dir.startsWith(root + path.sep)) {
      if (!seenDirs.has(dir)) {
        seenDirs.add(dir);
        candidateDirs.push(dir);
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  for (const dir of candidateDirs) {
    const subMeta = await readPackageMeta(path.join(dir, 'package.json'));
    if (!meta.title && subMeta.title) meta.title = subMeta.title;
    if (!meta.version && subMeta.version) meta.version = subMeta.version;
    if (meta.title && meta.version) break;
  }

  return meta;
}
