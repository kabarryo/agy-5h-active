import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');
const distDir = join(rootDir, 'dist');

mkdirSync(distDir, { recursive: true });

// 1. Bundle standalone Node MCP Server & Sidecar Daemon (zero node_modules required at runtime)
await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'server.mjs')],
  outfile: join(distDir, 'server.cjs'),
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  sourcemap: false,
  minify: true,
});

await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'sidecar.mjs')],
  outfile: join(distDir, 'sidecar.cjs'),
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  sourcemap: false,
  minify: true,
});

// 2. Bundle frontend UI JS and inline CSS + JS into self-contained dist/app.html
const uiBundle = await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'ui', 'app.mjs')],
  bundle: true,
  write: false,
  platform: 'browser',
  target: 'es2020',
  format: 'iife',
  minify: true,
});

const jsCode = uiBundle.outputFiles[0].text;
const cssCode = readFileSync(join(rootDir, 'src', 'ui', 'styles.css'), 'utf8');
const template = readFileSync(join(rootDir, 'src', 'ui', 'template.html'), 'utf8');

const html = template
  .replace('/*__INLINE_CSS__*/', () => cssCode)
  .replace('/*__INLINE_JS__*/', () => jsCode.replace(/<\/script>/gi, '<\\/script>'));

writeFileSync(join(distDir, 'app.html'), html, 'utf8');

console.log('[5h-active] Build complete: dist/server.cjs, dist/sidecar.cjs & dist/app.html');
