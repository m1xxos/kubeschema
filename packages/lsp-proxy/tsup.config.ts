import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/main.ts'],
  format: ['esm'],
  // Only the workspace packages get inlined — they are not published separately. Everything in
  // `dependencies` stays external (tsup's default): unlike a .vsix, this ships as an npm package
  // with a real node_modules, and bundling CJS dependencies into an ESM output makes esbuild emit
  // a `__require` shim that throws on `require("process")` at load time.
  noExternal: [/@kubeschema\//],
  clean: true,
  sourcemap: true,
  dts: false,
  target: 'node20',
  platform: 'node',
  loader: { '.json': 'json' },
});
