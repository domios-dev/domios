import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Both src/shared in development and dist/server in a bundle are two levels below the app root.
export const bundledLibraryDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../library');
