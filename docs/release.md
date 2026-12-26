# Release checklist

1. Match the versions in package manifests, Cargo, extension.toml and artifact names. Run the README checks and smoke-test both editor installations.
2. Run `corepack pnpm --filter kubeschema package` and `bash scripts/package-zed.sh` after both builds. Extract the Zed archive outside the checkout and set KUBESCHEMA_TEST_BIN to the absolute path of server/bin/kubeschema-lsp.mjs when running the tests.
3. Attach the VSIX, Zed archive, MP4 and SHA256SUMS to the GitHub release. Use CHANGELOG.md for the notes.

## Future catalog submissions

- Verify publisher ownership for m1xxos and submit the tested VSIX via Visual Studio Marketplace.
- Verify npm scope ownership for @kubeschema. Inspect the packed proxy, including its executable and bundled core. Test installation in an empty directory before publishing with public access.
- Verify automatic npm installation without a binary override. Export extensions/zed as a standalone extension repository with a regular LICENSE file. Register that repository in zed-industries/extensions and submit the catalog change for review.
