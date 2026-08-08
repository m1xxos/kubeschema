#!/usr/bin/env node
// Everything about the Zed extension that can be checked without Zed.
//
// Zed has no test harness for extensions, so the parts that are mechanically verifiable — the
// manifest, the wasm build, the path the extension tells Zed to run — are checked here, and the
// rest is a written procedure in extensions/zed/README.md. The failure this guards against is a
// manifest that loads but points Zed at a script that is not there.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ZED = join(REPO, 'extensions/zed');

const problems = [];
const notes = [];

function check(label, condition, detail) {
  if (condition) notes.push(`  ok    ${label}`);
  else problems.push(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
}

// --- manifest -------------------------------------------------------------

const manifestPath = join(ZED, 'extension.toml');
check('extension.toml exists', existsSync(manifestPath));

if (existsSync(manifestPath)) {
  const manifest = readFileSync(manifestPath, 'utf8');
  const field = (name) => manifest.match(new RegExp(`^${name}\\s*=\\s*"([^"]*)"`, 'm'))?.[1];

  check('has an id', Boolean(field('id')));
  check('has a version', Boolean(field('version')));
  check('declares schema_version = 1', /^schema_version\s*=\s*1\s*$/m.test(manifest));
  check(
    'registers a language server for YAML',
    /\[language_servers\.\w+\]/.test(manifest) && /languages\s*=\s*\[\s*"YAML"\s*\]/.test(manifest),
    'Zed matches this against its built-in language name, which is exactly "YAML"',
  );

  // The registry requires a licence file next to the extension; a symlink counts.
  check('has a LICENSE', existsSync(join(ZED, 'LICENSE')));
}

// --- the path the extension hands to Zed ----------------------------------

const libSource = readFileSync(join(ZED, 'src/lib.rs'), 'utf8');
const serverPath = libSource.match(/const SERVER_PATH: &str = "([^"]+)"/)?.[1];
const packageName = libSource.match(/const PACKAGE_NAME: &str = "([^"]+)"/)?.[1];

check('lib.rs names the npm package', Boolean(packageName));
check('lib.rs names the server script', Boolean(serverPath));

if (serverPath && packageName) {
  const proxy = JSON.parse(readFileSync(join(REPO, 'packages/lsp-proxy/package.json'), 'utf8'));
  check(
    'the npm package name matches the proxy package',
    packageName === proxy.name,
    `extension says ${packageName}, package is ${proxy.name}`,
  );

  const binField = Object.values(proxy.bin ?? {})[0];
  const expected = binField && `node_modules/${proxy.name}/${binField.replace(/^\.\//, '')}`;
  check(
    'the script path matches the package bin entry',
    serverPath === expected,
    `extension runs ${serverPath}, package publishes ${expected}`,
  );

  const binOnDisk = join(REPO, 'packages/lsp-proxy', binField ?? '');
  check('that bin exists locally', existsSync(binOnDisk));
  check(
    'the bin is executable',
    existsSync(binOnDisk) && (execFileSync('/bin/ls', ['-l', binOnDisk]).toString()[3] === 'x'),
    'Zed runs it through node, but a direct binary.path in settings will not work without +x',
  );
}

// --- toolchain ------------------------------------------------------------
//
// Zed compiles a dev extension itself, by running `rustc` from whatever PATH it inherited. A
// committed `.wasm` says nothing about whether it can: on a machine where rustup came from
// Homebrew the shims sit in a keg-only directory that nothing puts on PATH, and Zed fails with
// `failed to run rustc: No such file or directory` while every build here still succeeds.

function toolchain() {
  try {
    const version = execFileSync('rustc', ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    return version.toString().trim();
  } catch {
    return undefined;
  }
}

const rustc = toolchain();
check(
  'rustc is on PATH',
  Boolean(rustc),
  'Zed shells out to rustc and will refuse to install the dev extension without it. ' +
    'With Homebrew rustup: export PATH="$(brew --prefix rustup)/bin:$PATH" in your shell profile, ' +
    'then restart Zed so it picks the change up',
);
if (rustc) notes.push(`  note  ${rustc}`);

let targets = '';
try {
  targets = execFileSync('rustup', ['target', 'list', '--installed'], {
    stdio: ['ignore', 'pipe', 'ignore'],
  }).toString();
} catch {
  // No rustup: the rustc check above already says what to do.
}
if (rustc) {
  check(
    'the wasm32-wasip2 target is installed',
    targets.includes('wasm32-wasip2'),
    'run `rustup target add wasm32-wasip2`',
  );
}

// --- wasm build -----------------------------------------------------------

const wasm = join(ZED, 'target/wasm32-wasip2/release/zed_kubeschema.wasm');
if (existsSync(wasm)) {
  notes.push('  ok    wasm is built');
} else {
  notes.push('  note  wasm not built yet — run `pnpm zed:build`');
}

// --- report ---------------------------------------------------------------

console.log('Zed extension checks\n');
for (const note of notes) console.log(note);
for (const problem of problems) console.log(problem);

if (problems.length > 0) {
  console.log(`\n${problems.length} problem(s).`);
  process.exit(1);
}
console.log('\nAll mechanical checks passed. The rest needs Zed itself — see extensions/zed/README.md.');
