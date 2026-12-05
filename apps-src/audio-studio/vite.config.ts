import { builtinModules } from 'node:module';
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const nodeExternals = [...builtinModules, ...builtinModules.map((m) => `node:${m}`), 'playwright-core', 'workerpool'];

export default defineConfig(({ mode }) => {
  if (mode === 'server' || mode === 'mix-worker' || mode === 'media-worker') {
    return {
      plugins: mode === 'server' ? [{ name: 'plugin-offline-runner', generateBundle() { for (const name of ['offline-child.mjs', 'wam-env.mjs', 'plugin-context.mjs', 'byte-reader.mjs']) this.emitFile({ type: 'asset', fileName: name, source: readFileSync(new URL(`./src/domains/plugin/${name}`, import.meta.url), 'utf8') }); } }] : [],
      build: {
        outDir: 'dist/server',
        emptyOutDir: mode === 'server',
        ssr: mode === 'server' ? 'server/index.ts' : mode === 'mix-worker' ? 'src/domains/render/core/mix-worker.ts' : 'src/domains/library/media-worker.ts',
        target: 'node22',
        minify: false,
        rolldownOptions: { external: nodeExternals, output: { format: 'es', entryFileNames: mode === 'server' ? 'index.mjs' : mode === 'mix-worker' ? 'mix-worker.mjs' : 'media-worker.mjs', codeSplitting: false } },
      },
      ssr: { noExternal: true, external: nodeExternals },
    };
  }
  return {
    base: './',
    plugins: [react(), tailwindcss()],
    build: { outDir: 'dist', emptyOutDir: false, sourcemap: true },
    server: { host: '127.0.0.1', proxy: process.env.AUS_DEV_API ? { '/api': { target: process.env.AUS_DEV_API, changeOrigin: true } } : undefined },
  };
});
