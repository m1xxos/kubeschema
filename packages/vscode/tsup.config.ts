import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/extension.ts'],
  // The VSCode extension host is CommonJS, and everything except the `vscode` module itself has
  // to be bundled — extensions ship without a node_modules tree.
  format: ['cjs'],
  external: ['vscode'],
  noExternal: [/@kubeschema\//, 'minimatch'],
  clean: true,
  sourcemap: true,
  target: 'node20',
  platform: 'node',
  loader: { '.json': 'json' },
});
