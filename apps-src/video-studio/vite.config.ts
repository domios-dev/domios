import { builtinModules } from 'node:module';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const devApiTarget = process.env.VIDEO_STUDIO_API_URL;
const nodeExternals = [
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
  'playwright-core',
];

export default defineConfig(({ mode }) => {
  if (mode === 'server') {
    return {
      build: {
        outDir: 'dist/server',
        emptyOutDir: true,
        ssr: 'server/index.mjs',
        target: 'node22',
        minify: false,
        sourcemap: false,
        rolldownOptions: {
          external: nodeExternals,
          output: {
            format: 'es',
            entryFileNames: 'index.mjs',
            codeSplitting: false,
          },
        },
      },
      ssr: {
        noExternal: true,
        external: nodeExternals,
      },
    };
  }

  return {
    base: './',
    plugins: [react(), tailwindcss()],
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      sourcemap: true,
    },
    server: {
      host: '127.0.0.1',
      port: 5173,
      proxy: devApiTarget
        ? {
            '/api': {
              target: devApiTarget,
              changeOrigin: true,
            },
          }
        : undefined,
    },
  };
});
