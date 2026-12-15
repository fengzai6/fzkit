import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'session/index': 'src/session/index.ts',
    'axios/index': 'src/axios/index.ts',
    'http-client/index': 'src/http-client/index.ts',
    'sse/index': 'src/sse/index.ts',
  },
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
});
