import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { stripComments } from './code.js';

const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];

interface PathMapping {
  pattern: string;
  prefix: string;
  suffix: string;
  wildcard: boolean;
  baseDir: string;
  targets: string[];
}

interface TsConfigPaths {
  baseDir: string | null;
  mappings: PathMapping[];
}

function resolveExtendsPath(fromDir: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const candidate = path.resolve(fromDir, specifier);
  for (const option of [candidate, `${candidate}.json`, path.join(candidate, 'tsconfig.json')]) {
    if (existsSync(option) && option.endsWith('.json')) return option;
  }
  return null;
}

function loadTsConfigFile(configPath: string, depth = 0): TsConfigPaths {
  if (depth > 3 || !existsSync(configPath)) return { baseDir: null, mappings: [] };

  let rawConfig: { extends?: string | string[]; compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } };
  try {
    const raw = readFileSync(configPath, 'utf-8');
    // tsconfig admite comentarios (JSONC) y comas finales.
    const clean = stripComments(raw).replace(/,\s*([}\]])/g, '$1');
    rawConfig = JSON.parse(clean);
  } catch {
    return { baseDir: null, mappings: [] };
  }

  const configDir = path.dirname(configPath);
  let inheritedBaseDir: string | null = null;
  const inheritedMappings: PathMapping[] = [];

  const parents = Array.isArray(rawConfig.extends)
    ? rawConfig.extends
    : typeof rawConfig.extends === 'string' ? [rawConfig.extends] : [];

  for (const parentSpec of parents) {
    const parentPath = resolveExtendsPath(configDir, parentSpec);
    if (!parentPath) continue;
    const parent = loadTsConfigFile(parentPath, depth + 1);
    if (parent.baseDir) inheritedBaseDir = parent.baseDir;
    for (const mapping of parent.mappings) {
      const idx = inheritedMappings.findIndex((existing) => existing.pattern === mapping.pattern);
      if (idx !== -1) inheritedMappings.splice(idx, 1);
      inheritedMappings.push(mapping);
    }
  }

  const ownBaseUrl = rawConfig.compilerOptions?.baseUrl;
  const baseDir = typeof ownBaseUrl === 'string' ? path.resolve(configDir, ownBaseUrl) : inheritedBaseDir;
  // En TypeScript 4.1+, `paths` sin `baseUrl` se resuelve respecto al directorio del tsconfig que lo declara.
  const pathsBase = typeof ownBaseUrl === 'string' ? path.resolve(configDir, ownBaseUrl) : (inheritedBaseDir ?? configDir);

  const ownMappings: PathMapping[] = [];
  const rawPaths = rawConfig.compilerOptions?.paths;
  if (rawPaths && typeof rawPaths === 'object') {
    for (const [pattern, targets] of Object.entries(rawPaths)) {
      if (!Array.isArray(targets)) continue;
      const cleanTargets = targets.filter((target): target is string => typeof target === 'string');
      if (cleanTargets.length === 0) continue;
      const star = pattern.indexOf('*');
      ownMappings.push({
        pattern,
        prefix: star === -1 ? pattern : pattern.slice(0, star),
        suffix: star === -1 ? '' : pattern.slice(star + 1),
        wildcard: star !== -1,
        baseDir: pathsBase,
        targets: cleanTargets,
      });
    }
  }

  const ownPatterns = new Set(ownMappings.map((mapping) => mapping.pattern));
  return {
    baseDir,
    mappings: [...ownMappings, ...inheritedMappings.filter((mapping) => !ownPatterns.has(mapping.pattern))],
  };
}

/**
 * Lee archivos fuente una sola vez (ya sin comentarios) y resuelve imports relativos,
 * `paths`/`baseUrl` de `tsconfig.json` y alias habituales (`@/` y `~/`).
 */
export class SourceLoader {
  private cache = new Map<string, Promise<string | null>>();
  private tsConfig?: TsConfigPaths;

  constructor(readonly cwd: string) {}

  load(absolutePath: string): Promise<string | null> {
    const key = path.resolve(absolutePath);
    let cached = this.cache.get(key);
    if (!cached) {
      cached = readFile(key, 'utf-8').then(stripComments, () => null);
      this.cache.set(key, cached);
    }
    return cached;
  }

  private getTsConfig(): TsConfigPaths {
    this.tsConfig ??= loadTsConfigFile(path.join(this.cwd, 'tsconfig.json'));
    return this.tsConfig;
  }

  /** Resuelve `specifier` importado desde `fromFile` a una ruta absoluta existente, o `null` si es un paquete externo. */
  resolve(fromFile: string, specifier: string): string | null {
    if (specifier.startsWith('node:')) return null;

    const base: string[] = [];
    if (specifier.startsWith('.')) {
      base.push(path.resolve(path.dirname(fromFile), specifier));
    } else {
      const tsConfig = this.getTsConfig();
      for (const mapping of tsConfig.mappings) {
        if (!mapping.wildcard && specifier === mapping.prefix) {
          for (const target of mapping.targets) base.push(path.resolve(mapping.baseDir, target));
        } else if (
          mapping.wildcard
          && specifier.startsWith(mapping.prefix)
          && specifier.endsWith(mapping.suffix)
          && specifier.length >= mapping.prefix.length + mapping.suffix.length
        ) {
          const captured = specifier.slice(mapping.prefix.length, specifier.length - mapping.suffix.length);
          for (const target of mapping.targets) {
            base.push(path.resolve(mapping.baseDir, target.replace('*', captured)));
          }
        }
      }

      if (specifier.startsWith('@/') || specifier.startsWith('~/')) {
        const rest = specifier.slice(2);
        base.push(path.resolve(this.cwd, 'src', rest), path.resolve(this.cwd, rest));
      } else if (tsConfig.baseDir) {
        base.push(path.resolve(tsConfig.baseDir, specifier));
      }
    }

    for (const candidate of base) {
      // `./schemas.js` en TS suele apuntar a `./schemas.ts`.
      const withoutJs = candidate.replace(/\.(m|c)?js$/, '');
      const options = [
        candidate,
        ...EXTENSIONS.map((ext) => `${withoutJs}${ext}`),
        ...EXTENSIONS.map((ext) => path.join(candidate, `index${ext}`)),
      ];
      for (const option of options) {
        if (/\.[mc]?[jt]sx?$/.test(option) && existsSync(option)) return option;
      }
    }
    return null;
  }
}
