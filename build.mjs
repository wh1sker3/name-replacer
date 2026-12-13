// Usage: node build.mjs [--watch] [--test]
// --test bakes test settings into dist-test/ (used by the e2e suite).
import * as esbuild from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

const watch = process.argv.includes('--watch');
const testBuild = process.argv.includes('--test');
const outdir = testBuild ? 'dist-test' : 'dist';
const testSettings = testBuild ? await readFile('test/e2e/test-settings.json', 'utf8') : 'null';

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });
await cp('src/static', outdir, { recursive: true });
if (testBuild) {
  // Lets the e2e suite read the real DOM from the extension's side.
  const manifest = JSON.parse(await readFile(`${outdir}/manifest.json`, 'utf8'));
  manifest.permissions.push('scripting');
  await writeFile(`${outdir}/manifest.json`, JSON.stringify(manifest, null, 2));
}

const ctx = await esbuild.context({
  entryPoints: {
    content: 'src/content/index.ts',
    background: 'src/background/index.ts',
    options: 'src/ui/options.tsx',
    popup: 'src/ui/popup.tsx',
  },
  outdir,
  bundle: true,
  format: 'iife',
  target: 'firefox140',
  jsx: 'automatic',
  jsxImportSource: 'preact',
  define: { __TEST_SETTINGS__: testSettings, __TEST_BUILD__: String(testBuild) },
  // Test build: keep console errors (e.g. from WebAssembly startup) for the font log.
  banner: testBuild
    ? { js: 'globalThis.__errors = []; { const e = console.error; console.error = (...a) => { globalThis.__errors.push(a.map(String).join(" ")); e(...a); }; }' }
    : undefined,
  minifySyntax: true, // drops dead test-only code; output stays readable
  logLevel: 'info',
});

if (watch) {
  await ctx.watch();
} else {
  await ctx.rebuild();
  await ctx.dispose();
}
