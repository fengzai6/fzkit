import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const ROOT_RUNTIME_EXPORTS = ['createHttpClient'];
const HTTP_CLIENT_RUNTIME_EXPORTS = ['SseError', 'createHttpClient'];
const SSE_RUNTIME_EXPORTS = ['SseError', 'createSseClient'];
const SESSION_RUNTIME_EXPORTS = ['createCredential', 'createSession'];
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
  ...['session', 'axios'].flatMap((name) =>
    ['cjs', 'd.cts', 'd.mts', 'mjs'].map((ext) => `dist/${name}/index.${ext}`)
  ),
];

const require = createRequire(import.meta.url);

// Exercise the published archive outside the monorepo without Axios.
function checkStandaloneSession(dir, archive) {
  const packageDir = join(dir, 'node_modules', 'fzkit');
  mkdirSync(packageDir, { recursive: true });
  execFileSync('tar', ['-xzf', archive, '--strip-components=1', '-C', packageDir]);
  const consumer = [
    "import { createCredential, createSession } from 'fzkit/session';",
    "const shared = createCredential({ store: { read: () => 'old' }, refresh: () => 'new' });",
    'type Login = { accessToken: string; expiresAt: number };',
    'let stored: Login | null = null;',
    'const service = createCredential<Login>({',
    '  store: { read: () => stored, write: value => { stored = value; } },',
    '  refresh: async () => stored, refreshBufferMs: 60000,',
    '  resolve: value => ({ token: value.accessToken, expiresAt: value.expiresAt }),',
    '});',
    'const session = createSession({ credentials: { shared, service } });',
    'void session.credentials.shared.getCredential();',
  ].join('\n');
  for (const ext of ['cts', 'mts']) {
    writeFileSync(join(dir, `consumer.${ext}`), consumer);
  }
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        target: 'ES2022',
        lib: ['ES2022'],
        types: [],
        strict: true,
        noEmit: true,
      },
    })
  );
  execFileSync('yarn', ['tsc', '-p', dir], { cwd: PACKAGE_ROOT, stdio: 'inherit' });
  for (const mode of ['module', 'commonjs']) {
    const load = mode === 'module' ? "await import('fzkit/session')" : "require('fzkit/session')";
    const script = `const { createCredential, createSession } = ${load};
      if (typeof createCredential !== 'function' || typeof createSession !== 'function') throw Error('Missing session exports');`;
    execFileSync(process.execPath, [`--input-type=${mode}`, '-e', script], {
      cwd: dir,
      stdio: 'inherit',
    });
  }
}

function checkStandaloneSse(dir) {
  const parserPackage = dirname(require.resolve('eventsource-parser/package.json'));
  cpSync(parserPackage, join(dir, 'node_modules', 'eventsource-parser'), { recursive: true });
  const consumerDir = join(dir, 'sse-consumer');
  mkdirSync(consumerDir);
  for (const ext of ['cts', 'mts']) {
    writeFileSync(
      join(consumerDir, `consumer.${ext}`),
      "import { createSseClient, SseError } from 'fzkit/sse'; void createSseClient; void SseError;"
    );
  }
  writeFileSync(
    join(consumerDir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        target: 'ES2022',
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        types: [],
        strict: true,
        noEmit: true,
      },
    })
  );
  execFileSync('yarn', ['tsc', '-p', consumerDir], { cwd: PACKAGE_ROOT, stdio: 'inherit' });
  for (const mode of ['module', 'commonjs']) {
    const load = mode === 'module' ? "await import('fzkit/sse')" : "require('fzkit/sse')";
    const script = `const { createSseClient, SseError } = ${load};
      if (typeof createSseClient !== 'function' || typeof SseError !== 'function') throw Error('Missing SSE exports');`;
    execFileSync(process.execPath, [`--input-type=${mode}`, '-e', script], {
      cwd: consumerDir,
      stdio: 'inherit',
      env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
    });
  }
}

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
assertExports(await import('fzkit/session'), SESSION_RUNTIME_EXPORTS, 'ESM session');
assertExports(require('fzkit/session'), SESSION_RUNTIME_EXPORTS, 'CJS session');
assertExports(await import('fzkit/axios'), ['attachAxiosSession'], 'ESM axios');
assertExports(require('fzkit/axios'), ['attachAxiosSession'], 'CJS axios');

const cacheDir = mkdtempSync(join(tmpdir(), 'fzkit-npm-cache-'));

try {
  const output = execFileSync(
    'npm',
    ['pack', '--pack-destination', cacheDir, '--json', '--ignore-scripts', '--cache', cacheDir],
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
  checkStandaloneSession(cacheDir, join(cacheDir, packed.filename));
  checkStandaloneSse(cacheDir);
} finally {
  rmSync(cacheDir, { recursive: true, force: true });
}

console.log('fzkit package validation passed');
