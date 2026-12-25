// Bundle the extension (and its @shortlist/core dependency) into a single
// CJS file that VS Code can load. esbuild is a devDependency of the root.
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');

await build({
  entryPoints: [join(here, 'src', 'extension.ts')],
  bundle: true,
  outfile: join(here, 'dist', 'extension.js'),
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['vscode'],
  sourcemap: false,
  minify: false,
  absWorkingDir: root,
  logLevel: 'info'
});