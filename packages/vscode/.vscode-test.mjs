import { defineConfig } from '@vscode/test-cli';

export default defineConfig({
  label: 'integration',
  files: 'dist-test/**/*.test.js',
  version: process.env.KUBESCHEMA_TEST_VSCODE || 'stable',
  workspaceFolder: './test/fixtures',
  // The schema contributor API lives in redhat.vscode-yaml, so the test instance needs it. Nothing
  // else is installed, which is the point: this measures our behaviour rather than whatever the
  // developer happens to have enabled.
  // vscode-kubernetes-tools registers a schema contributor of its own. With two contributors the
  // YAML extension hands the language server an array of schema URIs, and that changes how ours is
  // applied — a case the first version of this suite missed entirely by testing in isolation.
  installExtensions: ['redhat.vscode-yaml', 'ms-kubernetes-tools.vscode-kubernetes-tools'],
  // A fresh test workspace is untrusted, and in restricted mode extensions that declare limited
  // untrusted support — ours does, since it fetches schemas — run degraded or not at all.
  launchArgs: ['--disable-workspace-trust'],
  mocha: {
    ...(process.env.KUBESCHEMA_TEST_GREP ? { grep: process.env.KUBESCHEMA_TEST_GREP } : {}),
    ui: 'bdd',
    timeout: 60_000,
    // Schemas are fetched over the network on first use; give the LSP room to settle.
    slow: 10_000,
  },
});
