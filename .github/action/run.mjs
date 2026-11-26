#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Runner multiplataforma de la GitHub Action oficial de Routier.
 * 1. Localiza el baseline OpenAPI (input explícito, rama base del PR en Git o archivo previo en disco).
 * 2. Regenera las colecciones solicitadas (`routier export`).
 * 3. Ejecuta `routier diff`, publica el resumen en `$GITHUB_STEP_SUMMARY` y expone outputs.
 * 4. Crea o actualiza un único comentario con marcador en el Pull Request y soporta `auto-commit`.
 */

const COMMENT_MARKER = '<!-- routier-api-diff -->';

function envBool(name, fallback = false) {
  const raw = (process.env[name] ?? '').trim().toLowerCase();
  if (!raw) return fallback;
  return raw === 'true' || raw === '1' || raw === 'yes';
}

function invokeRoutier(args) {
  const version = (process.env.INPUT_VERSION || 'latest').trim();
  const actionPath = process.env.GITHUB_ACTION_PATH || process.cwd();

  if (version === 'local') {
    const distCli = path.join(actionPath, 'dist', 'cli.js');
    if (existsSync(distCli)) {
      return execFileSync(process.execPath, [distCli, ...args], { encoding: 'utf8' });
    }
    const srcCli = path.join(actionPath, 'src', 'cli.ts');
    return execFileSync(process.execPath, ['--import', 'tsx', srcCli, ...args], { encoding: 'utf8' });
  }

  const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  return execFileSync(npxCmd, ['--yes', `routier@${version}`, ...args], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
}

function readLocalConfig(cwd) {
  const configPath = path.join(cwd, 'routier.json');
  if (!existsSync(configPath)) return {};
  try {
    return JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    return {};
  }
}

function tryReadGitBaseFile(cwd, targetFile) {
  const baseRef = (process.env.GITHUB_BASE_REF || '').trim();
  if (!baseRef) return null;

  try {
    const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' }).trim();
    const relPath = path.relative(repoRoot, targetFile).replace(/\\/g, '/');
    if (relPath.startsWith('..')) return null;

    for (const ref of [`origin/${baseRef}`, baseRef]) {
      try {
        const content = execFileSync('git', ['show', `${ref}:${relPath}`], {
          cwd: repoRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        JSON.parse(content);
        return content;
      } catch {
        // Intentar siguiente referencia
      }
    }
  } catch {
    return null;
  }
  return null;
}

function resolveBaseline(cwd, openapiFile, tempDir) {
  const explicitBase = (process.env.INPUT_BASE_OPENAPI || '').trim();
  const savedBaseline = path.join(tempDir, 'baseline-openapi.json');

  if (explicitBase) {
    const resolved = path.resolve(explicitBase);
    if (!existsSync(resolved)) {
      throw new Error(`Explicit base-openapi file not found at ${resolved}`);
    }
    copyFileSync(resolved, savedBaseline);
    return savedBaseline;
  }

  const fromGitBase = tryReadGitBaseFile(cwd, openapiFile);
  if (fromGitBase) {
    writeFileSync(savedBaseline, fromGitBase, 'utf8');
    return savedBaseline;
  }

  if (existsSync(openapiFile)) {
    copyFileSync(openapiFile, savedBaseline);
    return savedBaseline;
  }

  return null;
}

function parseExcludeList(raw) {
  return raw
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function writeOutputs(values) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const lines = Object.entries(values).map(([key, value]) => `${key}=${String(value)}`);
  appendFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
}

function readPullRequestNumber() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath || !existsSync(eventPath)) return null;
  try {
    const event = JSON.parse(readFileSync(eventPath, 'utf8'));
    return event.pull_request?.number ?? event.issue?.number ?? null;
  } catch {
    return null;
  }
}

async function upsertPullRequestComment(markdownReport) {
  if (!envBool('INPUT_COMMENT_ON_PR', true)) return;
  const token = (process.env.INPUT_GITHUB_TOKEN || '').trim();
  const repo = (process.env.GITHUB_REPOSITORY || '').trim();
  const prNumber = readPullRequestNumber();
  if (!token || !repo || !prNumber) return;

  const apiBase = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'routier-github-action',
  };
  const body = `${COMMENT_MARKER}\n${markdownReport}`;

  try {
    const listRes = await fetch(`${apiBase}/repos/${repo}/issues/${prNumber}/comments?per_page=100`, { headers });
    if (!listRes.ok) {
      console.warn(`::warning::Could not list PR comments (HTTP ${listRes.status}). Check pull-requests: write permission.`);
      return;
    }
    const comments = await listRes.json();
    const existing = Array.isArray(comments)
      ? comments.find((comment) => typeof comment?.body === 'string' && comment.body.includes(COMMENT_MARKER))
      : null;

    const targetUrl = existing
      ? `${apiBase}/repos/${repo}/issues/comments/${existing.id}`
      : `${apiBase}/repos/${repo}/issues/${prNumber}/comments`;
    const method = existing ? 'PATCH' : 'POST';

    const writeRes = await fetch(targetUrl, {
      method,
      headers,
      body: JSON.stringify({ body }),
    });
    if (!writeRes.ok) {
      console.warn(`::warning::Could not ${method} PR comment (HTTP ${writeRes.status}). Check pull-requests: write permission.`);
    }
  } catch (error) {
    console.warn(`::warning::Failed to update PR comment: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function autoCommitCollections(cwd, outDir) {
  if (!envBool('INPUT_AUTO_COMMIT', false)) return;
  const status = execFileSync('git', ['status', '--porcelain', '--', outDir], { cwd, encoding: 'utf8' }).trim();
  if (!status) return;

  const message = (process.env.INPUT_COMMIT_MESSAGE || 'chore: update API collections [skip ci]').trim();
  execFileSync('git', ['config', 'user.name', 'github-actions[bot]'], { cwd, stdio: 'inherit' });
  execFileSync('git', ['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com'], { cwd, stdio: 'inherit' });
  execFileSync('git', ['add', '--', outDir], { cwd, stdio: 'inherit' });
  execFileSync('git', ['commit', '-m', message], { cwd, stdio: 'inherit' });
  execFileSync('git', ['push'], { cwd, stdio: 'inherit' });
}

async function main() {
  const cwd = path.resolve(process.env.INPUT_CWD || '.');
  const localConfig = readLocalConfig(cwd);
  const outOption = (process.env.INPUT_OUT || '').trim() || localConfig.out || './routier-exports';
  const outDir = path.resolve(cwd, outOption);
  const openapiFile = path.join(outDir, 'routier-openapi.json');
  const format = ((process.env.INPUT_FORMAT || '').trim() || localConfig.format || 'all').toLowerCase();
  const framework = (process.env.INPUT_FRAMEWORK || '').trim();
  const baseUrl = (process.env.INPUT_BASE_URL || '').trim();
  const graphqlSchema = (process.env.INPUT_GRAPHQL_SCHEMA || '').trim();
  const excludes = parseExcludeList(process.env.INPUT_EXCLUDE || '');

  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'routier-action-'));
  try {
    const baselinePath = resolveBaseline(cwd, openapiFile, tempDir);

    const sharedFlags = [];
    if (framework) sharedFlags.push('--framework', framework);
    if (graphqlSchema) sharedFlags.push('--graphql-schema', graphqlSchema);
    if (excludes.length > 0) sharedFlags.push('--exclude', ...excludes);

    if (format !== 'none') {
      const exportArgs = ['export', '--cwd', cwd, '--format', format, '--out', outOption, '--no-interactive', ...sharedFlags];
      if (baseUrl) exportArgs.push('--base-url', baseUrl);
      process.stdout.write(invokeRoutier(exportArgs));
    }

    let diffResult = {
      hasChanges: false,
      hasBreakingChanges: false,
      summary: { breaking: 0, nonBreaking: 0, total: 0 },
      changes: [],
    };
    let markdownReport = '## Routier API Diff\n\nNo baseline OpenAPI specification was found; generated initial API collections.\n';

    if (baselinePath) {
      const diffCommon = ['diff', '--cwd', cwd, '--base', baselinePath, '--no-interactive', ...sharedFlags];
      if (format === 'all' || format === 'openapi') {
        diffCommon.push('--head', openapiFile);
      }
      diffResult = JSON.parse(invokeRoutier([...diffCommon, '--json']));
      markdownReport = invokeRoutier([...diffCommon, '--format', 'markdown']);
    }

    const markdownDir = process.env.RUNNER_TEMP || os.tmpdir();
    const markdownFile = path.join(markdownDir, 'routier-diff.md');
    writeFileSync(markdownFile, markdownReport, 'utf8');

    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdownReport}\n`, 'utf8');
    }

    writeOutputs({
      'has-changes': diffResult.hasChanges,
      'has-breaking-changes': diffResult.hasBreakingChanges,
      'breaking-count': diffResult.summary.breaking,
      'non-breaking-count': diffResult.summary.nonBreaking,
      'openapi-file': openapiFile,
      'markdown-file': markdownFile,
    });

    await upsertPullRequestComment(markdownReport);

    if (format !== 'none') {
      autoCommitCollections(cwd, outDir);
    }

    if (envBool('INPUT_FAIL_ON_BREAKING', false) && diffResult.hasBreakingChanges) {
      console.error(`::error::Detected ${diffResult.summary.breaking} breaking API contract change(s).`);
      process.exitCode = 1;
    } else if (envBool('INPUT_FAIL_ON_CHANGES', false) && diffResult.hasChanges) {
      console.error(`::error::Detected ${diffResult.summary.total} API contract change(s).`);
      process.exitCode = 1;
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

await main();
