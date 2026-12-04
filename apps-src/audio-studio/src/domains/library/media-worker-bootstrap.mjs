import { tsImport } from 'tsx/esm/api';
await tsImport(new URL('./media-worker.ts', import.meta.url).href, import.meta.url);
