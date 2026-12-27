import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const AXIOS_COMPAT_VERSION = process.env.FZKIT_COMPAT_AXIOS ?? '1.7.0';
const TS_COMPAT_VERSION = process.env.FZKIT_COMPAT_TS ?? '5.9.3';

const tempDir = mkdtempSync(join(tmpdir(), 'fzkit-compat-'));

try {
  const packOutput = execFileSync(
    'npm',
    ['pack', '--pack-destination', tempDir, '--json', '--ignore-scripts', '--cache', tempDir],
    { cwd: PACKAGE_ROOT, encoding: 'utf8' }
  );
  const [packed] = JSON.parse(packOutput);
  const tarball = join(tempDir, packed.filename);

  writeFileSync(
    join(tempDir, 'package.json'),
    JSON.stringify(
      {
        name: 'fzkit-compat-consumer',
        private: true,
        type: 'module',
      },
      null,
      2
    )
  );

  execFileSync(
    'npm',
    [
      'install',
      '--no-audit',
      '--no-fund',
      '--ignore-scripts',
      '--cache',
      tempDir,
      tarball,
      `axios@${AXIOS_COMPAT_VERSION}`,
      `typescript@${TS_COMPAT_VERSION}`,
    ],
    { cwd: tempDir, stdio: 'inherit' }
  );

  const consumerSource = [
    "import axios from 'axios';",
    "import { createCredential, createSession, CredentialError, isCredentialError, createSseClient, SseError } from 'fzkit';",
    "import { attachAxiosSession, type AttachAxiosSessionOptions } from 'fzkit/axios';",
    "import { createHttpClient } from 'fzkit/http-client';",
    "const credential = createCredential({ store: { read: () => 'old' }, refresh: () => 'new' });",
    'const session = createSession({ credentials: { credential } });',
    'const opts: AttachAxiosSessionOptions = { accessTokenHeaderName: "X-Token", accessTokenPrefix: "", unauthorizedStatusCode: 403, skipRefreshUrls: ["/auth"] };',
    'const detach = attachAxiosSession(axios.create({ baseURL: "https://api.example" }), credential, opts);',
    'const client = createHttpClient({ axiosConfig: { baseURL: "https://api.example" }, credential });',
    'const sse = createSseClient({ credential });',
    'void session; void detach; void client; void sse; void CredentialError; void isCredentialError; void SseError;',
  ].join('\n');

  writeFileSync(join(tempDir, 'consumer.mts'), consumerSource);
  writeFileSync(join(tempDir, 'consumer.cts'), consumerSource);
  writeFileSync(
    join(tempDir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        target: 'ES2022',
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        types: [],
        strict: true,
        skipLibCheck: true,
        noEmit: true,
      },
    })
  );

  execFileSync(join(tempDir, 'node_modules', '.bin', 'tsc'), ['-p', tempDir], {
    cwd: tempDir,
    stdio: 'inherit',
  });

  for (const mode of ['module', 'commonjs']) {
    const load = (spec) => (mode === 'module' ? `await import('${spec}')` : `require('${spec}')`);
    const script = `
      (async () => {
        const axios = (${load('axios')}).default ?? ${load('axios')};
        const root = ${load('fzkit')};
        const session = ${load('fzkit/session')};
        const sse = ${load('fzkit/sse')};
        const axiosAdapter = ${load('fzkit/axios')};
        const httpClient = ${load('fzkit/http-client')};
        const credential = root.createCredential({ store: { read: () => 'old' }, refresh: () => 'new' });
        if (!credential.active) throw Error('Expected active credential');
        credential.assertActive();
        let attachAttempts = 0;
        const attachedClient = axios.create({
          baseURL: 'https://api.example',
          adapter: async (config) => {
            attachAttempts += 1;
            const token = config.headers?.get?.('Authorization') ?? config.headers?.Authorization;
            if (attachAttempts === 1) {
              return Promise.reject(
                new axios.AxiosError('unauthorized', 'ERR_BAD_REQUEST', config, null, {
                  status: 401,
                  statusText: 'Unauthorized',
                  headers: {},
                  data: null,
                  config,
                })
              );
            }
            if (token !== 'Bearer new') throw Error('Expected refreshed token in attachAxiosSession, got ' + token);
            return { status: 200, statusText: 'OK', headers: {}, data: { attached: true }, config };
          },
        });
        const detach = axiosAdapter.attachAxiosSession(attachedClient, credential);
        const attachRes = await attachedClient.get('/orders');
        if (attachAttempts !== 2 || !attachRes.data || attachRes.data.attached !== true) {
          throw Error('Compat attachAxiosSession flow failed');
        }
        detach();
        let attempts = 0;
        const factoryCredential = root.createCredential({ store: { read: () => 'old' }, refresh: () => 'new' });
        const client = httpClient.createHttpClient({
          axiosConfig: {
            baseURL: 'https://api.example',
            adapter: async (config) => {
              attempts += 1;
              const token = config.headers?.get?.('Authorization') ?? config.headers?.Authorization;
              if (attempts === 1) {
                if (token !== 'Bearer old') throw Error('Expected initial token, got ' + token);
                return { status: 200, statusText: 'OK', headers: {}, data: JSON.stringify({ code: 40101 }), config };
              }
              if (token !== 'Bearer new') throw Error('Expected refreshed token, got ' + token);
              return { status: 200, statusText: 'OK', headers: {}, data: JSON.stringify({ code: 0, ok: true }), config };
            },
          },
          credential: factoryCredential,
          shouldRefreshByResponse: (res) => res.data && res.data.code === 40101,
        });
        const res = await client.get('/profile');
        if (attempts !== 2 || !res.data || res.data.ok !== true) {
          throw Error('Compat coordinator flow failed');
        }
        if (typeof client.sse !== 'function' || typeof session.createSession !== 'function' || typeof sse.createSseClient !== 'function') {
          throw Error('Missing runtime API in compat consumer');
        }
      })().catch((err) => { console.error(err); process.exit(1); });
    `;
    execFileSync(process.execPath, [`--input-type=${mode}`, '-e', script], {
      cwd: tempDir,
      stdio: 'inherit',
      env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
    });
  }

  console.log(
    `fzkit compat validation passed (axios@${AXIOS_COMPAT_VERSION}, typescript@${TS_COMPAT_VERSION})`
  );
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
