import { defineConfig } from '@vscode/test-cli';

export default defineConfig({
  label: 'integration',
  files: 'dist-test/**/*.test.js',
  version: 'stable',
  workspaceFolder: './test/fixtures',
  // The schema contributor API lives in redhat.vscode-yaml, so the test instance needs it. Nothing
  // else is installed, which is the point: this measures our behaviour rather than whatever the
  // developer happens to have enabled.
  installExtensions: ['redhat.vscode-yaml'],
  // A fresh test workspace is untrusted, and in restricted mode extensions that declare limited
  // untrusted support — ours does, since it fetches schemas — run degraded or not at all.
  launchArgs: ['--disable-workspace-trust'],
  mocha: {
    ui: 'bdd',
    timeout: 60_000,
    // Schemas are fetched over the network on first use; give the LSP room to settle.
    slow: 10_000,
  },
});
