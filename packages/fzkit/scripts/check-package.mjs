import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const ROOT_RUNTIME_EXPORTS = [
  'CredentialError',
  'SseError',
  'createCredential',
  'createSession',
  'createSseClient',
  'isCredentialError',
];
const HTTP_CLIENT_RUNTIME_EXPORTS = ['SseError', 'createHttpClient'];
const SSE_RUNTIME_EXPORTS = ['SseError', 'createSseClient'];
const SESSION_RUNTIME_EXPORTS = [
  'CredentialError',
  'createCredential',
  'createSession',
  'isCredentialError',
];
const AXIOS_RUNTIME_EXPORTS = ['attachAxiosSession'];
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

function assertNoAxiosImport(packageDir) {
  for (const rel of [
    'dist/index.mjs',
    'dist/index.cjs',
    'dist/index.d.mts',
    'dist/index.d.cts',
    'dist/session/index.mjs',
    'dist/session/index.cjs',
    'dist/session/index.d.mts',
    'dist/session/index.d.cts',
    'dist/sse/index.mjs',
    'dist/sse/index.cjs',
    'dist/sse/index.d.mts',
    'dist/sse/index.d.cts',
  ]) {
    const content = readFileSync(join(packageDir, rel), 'utf8');
    assert.equal(
      /(?:from\s+['"]axios(?:\/|['"])|import\s*\(?\s*['"]axios(?:\/|['"])|require\s*\(\s*['"]axios(?:\/|['"]))/.test(
        content
      ),
      false,
      `${rel} 不应依赖 axios`
    );
  }
}

// Exercise the published archive outside the monorepo without Axios.
function checkStandaloneCore(dir, archive) {
  const packageDir = join(dir, 'node_modules', 'fzkit');
  mkdirSync(packageDir, { recursive: true });
  execFileSync('tar', ['-xzf', archive, '--strip-components=1', '-C', packageDir]);
  assertNoAxiosImport(packageDir);

  const parserPackage = dirname(require.resolve('eventsource-parser/package.json'));
  cpSync(parserPackage, join(dir, 'node_modules', 'eventsource-parser'), { recursive: true });

  const consumer = [
    "import { createCredential, createSession, CredentialError, isCredentialError, createSseClient, SseError } from 'fzkit';",
    "import { createCredential as createSessionCred, createSession as makeSession } from 'fzkit/session';",
    "import { createSseClient as makeSse } from 'fzkit/sse';",
    "const shared = createCredential({ store: { read: () => 'old' }, refresh: () => 'new' });",
    'type Login = { accessToken: string; expiresAt: number };',
    'let stored: Login | null = null;',
    'const service = createSessionCred<Login>({',
    '  store: { read: () => stored, write: value => { stored = value; } },',
    '  refresh: async () => stored, refreshBufferMs: 60000,',
    '  resolve: value => ({ token: value.accessToken, expiresAt: value.expiresAt }),',
    '});',
    'const session = makeSession({ credentials: { shared, service } });',
    'const active: boolean = shared.active;',
    'shared.assertActive();',
    "const err = new CredentialError('cleared', 'cleared');",
    "void isCredentialError(err, 'cleared');",
    'void active;',
    'void session.credentials.shared.getCredential();',
    'void createSseClient; void makeSse; void SseError;',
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
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        types: [],
        strict: true,
        noEmit: true,
      },
    })
  );
  execFileSync('yarn', ['tsc', '-p', dir], { cwd: PACKAGE_ROOT, stdio: 'inherit' });

  for (const mode of ['module', 'commonjs']) {
    const loadRoot = mode === 'module' ? "await import('fzkit')" : "require('fzkit')";
    const loadSession =
      mode === 'module' ? "await import('fzkit/session')" : "require('fzkit/session')";
    const loadSse = mode === 'module' ? "await import('fzkit/sse')" : "require('fzkit/sse')";
    const script = `
      const root = ${loadRoot};
      const session = ${loadSession};
      const sse = ${loadSse};
      for (const name of ${JSON.stringify(ROOT_RUNTIME_EXPORTS)}) {
        if (root[name] === undefined) throw Error('Missing root export: ' + name);
      }
      for (const name of ${JSON.stringify(SESSION_RUNTIME_EXPORTS)}) {
        if (session[name] === undefined) throw Error('Missing session export: ' + name);
      }
      for (const name of ${JSON.stringify(SSE_RUNTIME_EXPORTS)}) {
        if (sse[name] === undefined) throw Error('Missing sse export: ' + name);
      }
    `;
    execFileSync(process.execPath, [`--input-type=${mode}`, '-e', script], {
      cwd: dir,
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

assertExports(await import('fzkit'), ROOT_RUNTIME_EXPORTS, 'ESM 根入口');
assertExports(await import('fzkit/http-client'), HTTP_CLIENT_RUNTIME_EXPORTS, 'ESM http-client');
assertExports(await import('fzkit/sse'), SSE_RUNTIME_EXPORTS, 'ESM sse');
assertExports(require('fzkit'), ROOT_RUNTIME_EXPORTS, 'CJS 根入口');
assertExports(require('fzkit/http-client'), HTTP_CLIENT_RUNTIME_EXPORTS, 'CJS http-client');
assertExports(require('fzkit/sse'), SSE_RUNTIME_EXPORTS, 'CJS sse');
assertExports(await import('fzkit/session'), SESSION_RUNTIME_EXPORTS, 'ESM session');
assertExports(require('fzkit/session'), SESSION_RUNTIME_EXPORTS, 'CJS session');
assertExports(await import('fzkit/axios'), AXIOS_RUNTIME_EXPORTS, 'ESM axios');
assertExports(require('fzkit/axios'), AXIOS_RUNTIME_EXPORTS, 'CJS axios');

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
  checkStandaloneCore(cacheDir, join(cacheDir, packed.filename));
} finally {
  rmSync(cacheDir, { recursive: true, force: true });
}

console.log('fzkit package validation passed');
