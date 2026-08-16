import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const ROOT_RUNTIME_EXPORTS = ['createHttpClient'];
const HTTP_CLIENT_RUNTIME_EXPORTS = ['SseError', 'TokenRefreshManager', 'createHttpClient'];
const SSE_RUNTIME_EXPORTS = ['SseError', 'createSseClient'];
const REQUIRED_FILES = [
  'LICENSE',
  'README.md',
  'CHANGELOG.md',
  'package.json',
  'dist/index.cjs',
  'dist/index.d.cts',
  'dist/index.d.mts',
  'dist/index.mjs',
  'dist/http-client/index.cjs',
  'dist/http-client/index.d.cts',
  'dist/http-client/index.d.mts',
  'dist/http-client/index.mjs',
  'dist/sse/index.cjs',
  'dist/sse/index.d.cts',
  'dist/sse/index.d.mts',
  'dist/sse/index.mjs',
];

const require = createRequire(import.meta.url);

execFileSync('yarn', ['tsc', '-p', 'scripts/tsconfig.json'], {
  cwd: PACKAGE_ROOT,
  stdio: 'inherit',
});

const assertExports = (module, expected, label) => {
  assert.deepEqual(Object.keys(module).sort(), expected, `${label} exports 不匹配`);
};

const rootEsm = await import('fzkit');
const httpClientEsm = await import('fzkit/http-client');
const sseEsm = await import('fzkit/sse');
const rootCjs = require('fzkit');
const httpClientCjs = require('fzkit/http-client');
const sseCjs = require('fzkit/sse');

assertExports(rootEsm, ROOT_RUNTIME_EXPORTS, 'ESM 根入口');
assertExports(httpClientEsm, HTTP_CLIENT_RUNTIME_EXPORTS, 'ESM http-client');
assertExports(sseEsm, SSE_RUNTIME_EXPORTS, 'ESM sse');
assertExports(rootCjs, ROOT_RUNTIME_EXPORTS, 'CJS 根入口');
assertExports(httpClientCjs, HTTP_CLIENT_RUNTIME_EXPORTS, 'CJS http-client');
assertExports(sseCjs, SSE_RUNTIME_EXPORTS, 'CJS sse');

const cacheDir = mkdtempSync(join(tmpdir(), 'fzkit-npm-cache-'));

try {
  const output = execFileSync(
    'npm',
    ['pack', '--dry-run', '--json', '--ignore-scripts', '--cache', cacheDir],
    { cwd: PACKAGE_ROOT, encoding: 'utf8' }
  );
  const [packed] = JSON.parse(output);
  const filePaths = packed.files.map(({ path }) => path);
  const filePathSet = new Set(filePaths);

  const { version: packageVersion } = require('../package.json');
  assert.equal(packed.name, 'fzkit');
  assert.equal(packed.version, packageVersion);

  for (const path of REQUIRED_FILES) {
    assert(filePathSet.has(path), `npm 包缺少文件: ${path}`);
  }

  const unexpectedFiles = filePaths.filter(
    (path) =>
      !['LICENSE', 'README.md', 'CHANGELOG.md', 'package.json'].includes(path) &&
      !path.startsWith('dist/')
  );

  assert.deepEqual(unexpectedFiles, [], 'npm 包包含白名单之外的文件');
} finally {
  rmSync(cacheDir, { recursive: true, force: true });
}

console.log('fzkit package validation passed');
