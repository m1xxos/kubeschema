import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { SchemaIndexData } from '@kubeschema/core';
import { StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node.js';

import { createProxy } from './proxy.js';
import indexData from '@kubeschema/core/data/index.json';

const require = createRequire(import.meta.url);

interface Args {
  server?: string;
  log?: string;
  cacheDir?: string;
  trace: boolean;
}

/** `$XDG_CACHE_HOME/kubeschema/schemas`, falling back to `~/.cache`. */
function defaultCacheDir(): string {
  const base = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(base, 'kubeschema', 'schemas');
}

export function main(argv: string[] = process.argv.slice(2)): void {
  const args = parseArgs(argv);
  const log = createLogger(args);

  const serverPath = args.server ?? require.resolve('yaml-language-server/bin/yaml-language-server');

  // Spawn through process.execPath rather than relying on a `node` on PATH: under Zed the Node
  // runtime is a managed binary that the user's shell knows nothing about.
  const child = spawn(process.execPath, [serverPath, '--stdio'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });

  child.on('error', (error) => {
    log(`failed to start yaml-language-server: ${error.message}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    log(`yaml-language-server exited (code=${code} signal=${signal})`);
    process.exit(code ?? 0);
  });

  const cacheDir = args.cacheDir ?? defaultCacheDir();

  const proxy = createProxy({
    indexData: indexData as unknown as SchemaIndexData,
    clientReader: new StreamMessageReader(process.stdin),
    clientWriter: new StreamMessageWriter(process.stdout),
    serverReader: new StreamMessageReader(child.stdout!),
    serverWriter: new StreamMessageWriter(child.stdin!),
    cacheDir,
    log,
  });

  const shutdown = (signal: NodeJS.Signals): void => {
    log(`received ${signal}, stopping`);
    proxy.dispose();
    child.kill(signal);
    setTimeout(() => child.kill('SIGKILL'), 2000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  log(`kubeschema-lsp started (server: ${serverPath}, cache: ${cacheDir})`);
}

function parseArgs(argv: string[]): Args {
  const args: Args = { trace: false };

  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--server':
        args.server = argv[++i];
        break;
      case '--log':
        args.log = argv[++i];
        break;
      case '--cache-dir':
        args.cacheDir = argv[++i];
        break;
      case '--trace':
        args.trace = true;
        break;
    }
  }

  return args;
}

/**
 * stdout is the LSP channel, so diagnostics of our own must never go there. stderr is inherited
 * by the editor (Zed puts it in Zed.log); `--log` adds a file for when even that is awkward.
 */
function createLogger(args: Args): (message: string) => void {
  return (message: string): void => {
    const line = `[kubeschema] ${message}`;
    if (args.log) {
      try {
        appendFileSync(args.log, `${new Date().toISOString()} ${line}\n`);
      } catch {
        // A broken log path must not take the language server down.
      }
    }
    if (args.trace || args.log === undefined) process.stderr.write(`${line}\n`);
  };
}
