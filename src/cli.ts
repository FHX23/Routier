#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { log } from '@clack/prompts';
import { Command, Option } from 'commander';
import color from 'picocolors';
import { diffOpenAPI, formatDiffMarkdown } from './diff.js';
import { writeExports, type ExportFormat, type GroupBy, type SortMode } from './exporters/index.js';
import { generateOpenAPI } from './generators/openapi.js';
import { scanProject } from './scanner.js';
import {
  SUPPORTED_FORMATS,
  SUPPORTED_FRAMEWORKS,
  SUPPORTED_GROUP_BY,
  SUPPORTED_SORT,
  resolveConfig,
  validateConfig,
} from './config.js';
import type { RoutierConfig } from './types.js';

const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

interface CommonOptions {
  cwd?: string;
  framework?: string;
  graphqlSchema?: string;
  exclude?: string[];
  interactive?: boolean;
}

interface ScanOptions extends CommonOptions {
  json?: boolean;
}

interface ExportOptions extends CommonOptions {
  format?: string;
  groupBy?: string;
  sort?: string;
  out?: string;
  baseUrl?: string;
}

interface DiffOptions extends CommonOptions {
  base?: string;
  head?: string;
  format?: 'text' | 'markdown' | 'json';
  json?: boolean;
  failOnBreaking?: boolean;
  failOnChanges?: boolean;
}

async function readOpenAPIFile(filePath: string, role: string): Promise<any> {
  try {
    const raw = await readFile(filePath, 'utf-8');
    return JSON.parse(raw);
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      throw new Error(`${role} OpenAPI file not found at ${filePath}. Run "routier export --format openapi" first or pass --base <file>.`);
    }
    throw new Error(`Could not read ${role} OpenAPI file at ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function loadResolvedConfig(cwd: string, cliOptions: Partial<RoutierConfig>, interactive: boolean) {
  const config = await resolveConfig(cwd, cliOptions, { interactive });
  const errors = validateConfig(config);
  if (errors.length > 0) {
    throw new Error(errors.join('\n'));
  }
  return config;
}

function fail(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  log.error(message);
  process.exitCode = 1;
}

const program = new Command();

program
  .name('routier')
  .description('Scan Next.js, Express, Fastify, NestJS, Astro and GraphQL projects and generate OpenAPI, Postman and Insomnia collections.')
  .version(version, '-v, --version', 'Print the Routier version')
  .helpCommand('help [command]', 'Show help for a command')
  .addHelpText('after', `
Examples:
  $ routier scan
  $ routier scan --json > routes.json
  $ routier export --format all --base-url http://localhost:3000
  $ routier diff --fail-on-breaking

Docs: https://github.com/FHX23/Routier#readme`);

program
  .command('scan')
  .description('List the REST endpoints and GraphQL operations found in a project')
  .option('--cwd <path>', 'Project directory', '.')
  .addOption(new Option('--framework <framework>', 'Framework to scan (default: auto)').choices([...SUPPORTED_FRAMEWORKS]))
  .option('--graphql-schema <path>', 'Explicit GraphQL schema file (.graphql or .gql)')
  .option('--exclude <globs...>', 'Glob patterns to skip (e.g. "**/mocks/**")')
  .option('--json', 'Print the scan result as JSON (implies --no-interactive)')
  .option('--no-interactive', 'Never prompt to create routier.json')
  .addHelpText('after', `
Examples:
  $ routier scan
  $ routier scan --cwd ./apps/api --framework express
  $ routier scan --graphql-schema ./schema.graphql
  $ routier scan --json --exclude "**/mocks/**"`)
  .action(async (options: ScanOptions) => {
    try {
      const cwd = path.resolve(options.cwd ?? '.');
      const interactive = options.interactive !== false && !options.json;
      const config = await loadResolvedConfig(cwd, {
        framework: options.framework as RoutierConfig['framework'],
        graphqlSchema: options.graphqlSchema,
        exclude: options.exclude,
      }, interactive);

      const result = await scanProject({
        cwd,
        framework: config.framework,
        graphqlSchema: config.graphqlSchema,
        exclude: config.exclude,
      });

      if (options.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }

      log.info(color.cyan(`REST endpoints found: ${result.endpoints.length}`));
      for (const endpoint of result.endpoints) {
        log.step(`${endpoint.methods.join(', ')} ${endpoint.path} ${color.dim(`(${endpoint.router}) ${endpoint.sourceFile}`)}`);
      }

      log.info(color.magenta(`GraphQL operations found: ${result.graphqlOperations.length}`));
      for (const operation of result.graphqlOperations) {
        log.step(`${operation.type} ${operation.name} ${color.dim(operation.sourceFile)}`);
      }

      for (const warning of result.warnings) {
        log.warn(warning);
      }
    } catch (error) {
      fail(error);
    }
  });

program
  .command('export')
  .description('Generate OpenAPI, Postman and/or Insomnia files')
  .option('--cwd <path>', 'Project directory', '.')
  .addOption(new Option('--framework <framework>', 'Framework to scan (default: auto)').choices([...SUPPORTED_FRAMEWORKS]))
  .addOption(new Option('--format <format>', 'Output format (default: all)').choices([...SUPPORTED_FORMATS]))
  .addOption(new Option('--group-by <mode>', 'Folder grouping for collections (default: type)').choices([...SUPPORTED_GROUP_BY]))
  .addOption(new Option('--sort <mode>', 'Request ordering (default: alpha)').choices([...SUPPORTED_SORT]))
  .option('--out <path>', 'Output directory, relative to --cwd (default: ./routier-exports)')
  .option('--base-url <url>', 'Base URL for requests (default: {{baseUrl}} variable)')
  .option('--graphql-schema <path>', 'Explicit GraphQL schema file (.graphql or .gql)')
  .option('--exclude <globs...>', 'Glob patterns to skip (e.g. "**/mocks/**")')
  .option('--no-interactive', 'Never prompt to create routier.json')
  .addHelpText('after', `
Examples:
  $ routier export
  $ routier export --format openapi
  $ routier export --format postman --group-by method --sort alpha
  $ routier export --cwd ./app --out ./collections --base-url http://localhost:3000`)
  .action(async (options: ExportOptions) => {
    try {
      const cwd = path.resolve(options.cwd ?? '.');
      const config = await loadResolvedConfig(cwd, {
        framework: options.framework as RoutierConfig['framework'],
        format: options.format as RoutierConfig['format'],
        groupBy: options.groupBy as RoutierConfig['groupBy'],
        sort: options.sort as RoutierConfig['sort'],
        out: options.out,
        baseUrl: options.baseUrl,
        graphqlSchema: options.graphqlSchema,
        exclude: options.exclude,
      }, options.interactive !== false);

      const result = await scanProject({
        cwd,
        framework: config.framework,
        graphqlSchema: config.graphqlSchema,
        exclude: config.exclude,
      });

      const writtenFiles = await writeExports(result, {
        cwd,
        outDir: config.out ?? './routier-exports',
        format: (config.format ?? 'all') as ExportFormat,
        baseUrl: config.baseUrl ?? '{{baseUrl}}',
        groupBy: (config.groupBy ?? 'type') as GroupBy,
        sort: (config.sort ?? 'alpha') as SortMode,
      });

      log.info(`${result.endpoints.length} REST endpoints, ${result.graphqlOperations.length} GraphQL operations`);
      if (result.endpoints.length === 0 && result.graphqlOperations.length === 0) {
        log.warn('No REST endpoints or GraphQL operations were found.');
      }
      for (const file of writtenFiles) {
        log.success(`Written ${path.relative(process.cwd(), file) || file}`);
      }

      for (const warning of result.warnings) {
        log.warn(warning);
      }
    } catch (error) {
      fail(error);
    }
  });

program
  .command('diff')
  .description('Compare a baseline OpenAPI spec against the current project code or another OpenAPI file')
  .option('--cwd <path>', 'Project directory', '.')
  .option('--base <file>', 'Baseline OpenAPI JSON file (default: <out>/routier-openapi.json)')
  .option('--head <file>', 'Target OpenAPI JSON file (if omitted, scans current source code)')
  .addOption(new Option('--framework <framework>', 'Framework to scan when --head is omitted (default: auto)').choices([...SUPPORTED_FRAMEWORKS]))
  .option('--graphql-schema <path>', 'Explicit GraphQL schema file (.graphql or .gql)')
  .option('--exclude <globs...>', 'Glob patterns to skip (e.g. "**/mocks/**")')
  .addOption(new Option('--format <format>', 'Output format (default: text)').choices(['text', 'markdown', 'json']))
  .option('--json', 'Print the diff result as JSON (shorthand for --format json)')
  .option('--fail-on-breaking', 'Exit with code 1 if any breaking API change is detected')
  .option('--fail-on-changes', 'Exit with code 1 if any API change (breaking or non-breaking) is detected')
  .option('--no-interactive', 'Never prompt to create routier.json')
  .addHelpText('after', `
Examples:
  $ routier diff
  $ routier diff --base ./main-openapi.json --format markdown --fail-on-breaking
  $ routier diff --base ./old.json --head ./new.json --json
  $ routier diff --fail-on-changes`)
  .action(async (options: DiffOptions) => {
    try {
      const cwd = path.resolve(options.cwd ?? '.');
      const config = await loadResolvedConfig(cwd, {
        framework: options.framework as RoutierConfig['framework'],
        graphqlSchema: options.graphqlSchema,
        exclude: options.exclude,
      }, false);

      const defaultBase = path.resolve(cwd, config.out ?? './routier-exports', 'routier-openapi.json');
      const basePath = options.base ? path.resolve(options.base) : defaultBase;
      const baseOpenAPI = await readOpenAPIFile(basePath, 'Baseline');

      let headOpenAPI: any;
      if (options.head) {
        headOpenAPI = await readOpenAPIFile(path.resolve(options.head), 'Head');
      } else {
        const scan = await scanProject({
          cwd,
          framework: config.framework,
          graphqlSchema: config.graphqlSchema,
          exclude: config.exclude,
        });
        headOpenAPI = generateOpenAPI(scan, { baseUrl: config.baseUrl ?? '{{baseUrl}}' });
      }

      const diff = diffOpenAPI(baseOpenAPI, headOpenAPI);
      const outputFormat = options.json ? 'json' : (options.format ?? 'text');

      if (outputFormat === 'json') {
        process.stdout.write(`${JSON.stringify(diff, null, 2)}\n`);
      } else if (outputFormat === 'markdown') {
        process.stdout.write(formatDiffMarkdown(diff));
      } else if (!diff.hasChanges) {
        log.success('No API contract changes detected.');
      } else {
        log.info(
          `${color.red(`${diff.summary.breaking} breaking`)}, ${color.green(`${diff.summary.nonBreaking} non-breaking`)} (${diff.summary.total} total)`,
        );
        for (const change of diff.changes) {
          const badge = change.severity === 'breaking' ? color.red('[BREAKING]') : color.cyan('[ADDED/CHANGED]');
          log.step(`${badge} ${color.bold(change.target)} — ${change.message}`);
        }
      }

      if ((options.failOnBreaking && diff.hasBreakingChanges) || (options.failOnChanges && diff.hasChanges)) {
        process.exitCode = 1;
      }
    } catch (error) {
      fail(error);
    }
  });

await program.parseAsync(process.argv);
