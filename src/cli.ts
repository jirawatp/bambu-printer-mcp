import type { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { ServiceError } from './domain.js';
import { buildLiveConfig, takeLiveInputFromEnv } from './lan-config.js';
import type { LiveConfig } from './lan-config.js';
import { admitContract } from './lan-contract.js';
import type { Admission } from './lan-contract.js';
import { LanReadOnlySession, LiveSessionError } from './lan-session.js';
import type { LiveSession } from './lan-session.js';
import { createTlsChannelFactory } from './lan-tls.js';
import { readBoundedRegularFile } from './safe-file.js';
import { PrinterService } from './service.js';
import { createServer } from './server.js';
import { CONFIG_ENV, loadConfig, realConfigIo } from './bambu-config.js';
import type { AppConfig, ConfigIo } from './bambu-config.js';
import { startHttpServer } from './http-server.js';
import type { HttpOptions, RunningHttpServer } from './http-server.js';
import { createLiveApp } from './live-app.js';
import type { LiveApp } from './live-app.js';
import { createLiveServer } from './live-server.js';

type ServerTransport = Parameters<McpServer['connect']>[0];

/** Seams for the optional operator-enabled X2D LAN read-only path. */
export interface LiveRuntime {
  /** Inherited environment; operator values are read from it and then removed. */
  env: Record<string, string | undefined>;
  /** Contract admission, checked before any input is read. The real value is the ledger rule; there is no override. */
  admission(): Admission;
  /** Bounded read of a regular file only. */
  readFile(path: string): string;
  createSession(config: LiveConfig): LiveSession;
}

/** Process-facing seams so lifecycle behavior can be tested without real stdio or signals. */
export interface CliRuntime {
  stdout(text: string): void;
  stderr(text: string): void;
  onSignal(signal: 'SIGINT' | 'SIGTERM', handler: () => void): void;
  offSignal(signal: 'SIGINT' | 'SIGTERM', handler: () => void): void;
  setExitCode(code: number): void;
  createTransport(): ServerTransport;
  createServer(service: PrinterService): Pick<McpServer, 'connect' | 'close'>;
  /** Absent means the LAN read-only flag cannot be honored. */
  live?: LiveRuntime;
  /** Absent means real printers (--printers) cannot be served. */
  printers?: PrintersRuntime;
}

/** Seams for serving real printers from the operator config file. */
export interface PrintersRuntime {
  env: Record<string, string | undefined>;
  io: ConfigIo;
  createApp(config: AppConfig): LiveApp;
  startHttp(options: HttpOptions): Promise<RunningHttpServer>;
}

const MAX_CA_FILE_BYTES = 16_384;

export const defaultRuntime: CliRuntime = {
  stdout: (text) => { process.stdout.write(text); },
  stderr: (text) => { process.stderr.write(text); },
  onSignal: (signal, handler) => { process.once(signal, handler); },
  offSignal: (signal, handler) => { process.off(signal, handler); },
  setExitCode: (code) => { process.exitCode = code; },
  createTransport: () => new StdioServerTransport(),
  createServer: (service) => createServer(service),
  live: {
    env: process.env,
    admission: admitContract,
    readFile: (path) => readBoundedRegularFile(path, MAX_CA_FILE_BYTES),
    createSession: (config) => new LanReadOnlySession({ config, channelFactory: createTlsChannelFactory() }),
  },
  printers: {
    env: process.env,
    io: realConfigIo(),
    createApp: (config) => createLiveApp(config),
    startHttp: (options) => startHttpServer(options),
  },
};

const LIVE_FLAG = '--enable-x2d-lan-readonly';
const PRINTERS_FLAG = '--printers';
const HTTP_FLAG = '--http';
const ALLOWED_OPTIONS = new Set(['--enable-mock-controls', '--enable-mock-camera', LIVE_FLAG, PRINTERS_FLAG, HTTP_FLAG, '--help']);

/**
 * Serve the owner's real printers from the config file named by BAMBU_MCP_CONFIG, over stdio or,
 * with --http, over Streamable HTTP on the configured local address. Returns an exit code like runCli.
 */
async function runPrinters(http: boolean, runtime: CliRuntime): Promise<number> {
  const printers = runtime.printers;
  if (printers === undefined) {
    runtime.stderr('Real printer support is unavailable in this runtime.\n');
    return 2;
  }
  const path = printers.env[CONFIG_ENV];
  if (path === undefined || path.length === 0) {
    runtime.stderr(`Set ${CONFIG_ENV} to the absolute path of your printer config file (see docs/real-printers.md).\n`);
    return 2;
  }
  let config: AppConfig;
  try {
    config = loadConfig(path, printers.io);
  } catch (error) {
    runtime.stderr(`${error instanceof ServiceError ? error.message : 'The printer config could not be loaded.'}\n`);
    return 2;
  }
  if (http && config.http === null) {
    runtime.stderr('--http needs an "http" section with a token in the printer config.\n');
    return 2;
  }
  if (http && config.confirmation === 'agent') {
    // Over HTTP, anyone holding the URL could otherwise start a print with no code from the owner.
    runtime.stderr('--http requires "confirmation": "notification-code" so that a print needs the code pushed to your phone.\n');
    return 2;
  }
  const app = printers.createApp(config);
  let httpServer: RunningHttpServer | null = null;
  let stdioServer: Pick<McpServer, 'connect' | 'close'> | null = null;
  let released = false;
  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    try {
      runtime.offSignal('SIGINT', close);
      runtime.offSignal('SIGTERM', close);
    } catch { /* best effort */ }
    try {
      await httpServer?.close();
      await stdioServer?.close();
      await app.close();
    } catch {
      runtime.stderr('Shutdown did not complete cleanly.\n');
      runtime.setExitCode(1);
    }
  };
  function close(): void { void release(); }
  try {
    runtime.onSignal('SIGINT', close);
    runtime.onSignal('SIGTERM', close);
    if (http) {
      const settings = config.http!;
      httpServer = await printers.startHttp({
        host: settings.host,
        port: settings.port,
        token: settings.token,
        createServer: () => createLiveServer(app.runtime),
        camera: (printerId) => app.runtime.cameras.get(printerId) ?? null,
        onError: (message) => { runtime.stderr(`${message}\n`); },
      });
      runtime.stderr(`Serving ${config.printers.length} printer(s) over MCP HTTP at ${httpServer.url} (token required). Publish it through a TLS tunnel; see docs/real-printers.md.\n`);
      if (app.runtime.cameras.size > 0) runtime.stderr('Camera pages: /camera/<token>/<printerId> on the same address.\n');
    } else {
      const server = createLiveServer(app.runtime);
      stdioServer = server;
      const transport = runtime.createTransport();
      const priorOnClose = transport.onclose;
      transport.onclose = () => {
        try { priorOnClose?.(); } catch { /* keep closing */ }
        close();
      };
      await server.connect(transport);
    }
  } catch {
    await release();
    runtime.stderr(http ? 'HTTP startup failed (is the port already in use?).\n' : 'MCP stdio startup failed.\n');
    return 1;
  }
  return 0;
}

/**
 * Mock-by-default startup. Returns a process exit code: 0 once serving (or after --help),
 * 2 for an unsupported option or a closed/invalid live admission (admission is checked before any input is read), and 1 when startup fails.
 * Diagnostics go to stderr only; stdout stays reserved for MCP protocol messages.
 * `--enable-x2d-lan-readonly` additionally starts one operator-supplied, subscribe-only X2D
 * observation; its inputs come only from the inherited environment, never from arguments.
 */
export async function runCli(args: string[], runtime: CliRuntime = defaultRuntime): Promise<number> {
  if (args.some((arg) => !ALLOWED_OPTIONS.has(arg))) {
    runtime.stderr('Unsupported option. Only --enable-mock-controls, --enable-mock-camera, --enable-x2d-lan-readonly, --printers, --http and --help are accepted; none takes a value. Hardware transport is unavailable except through --enable-x2d-lan-readonly or --printers with BAMBU_MCP_CONFIG.\n');
    return 2;
  }
  if (args.includes('--help')) {
    runtime.stdout('bambu-printer-mcp (mock by default)\n\nUsage: node dist/src/cli.js [--enable-mock-controls] [--enable-mock-camera] [--enable-x2d-lan-readonly]\n       node dist/src/cli.js --printers [--http]\n\nDefault: read-only synthetic telemetry over MCP stdio. No real printer transport exists unless the operator passes --enable-x2d-lan-readonly, which adds one subscribe-only X2D telemetry observation (unverified contract, no controls, no camera). Its inputs come only from the inherited environment; see docs/hardware-validation.md.\n\n--printers serves the real printers listed in the config file named by BAMBU_MCP_CONFIG (status, print with owner confirmation, pause/resume/stop, notifications); --http serves them over Streamable HTTP instead of stdio. See docs/real-printers.md.\n');
    return 0;
  }
  if (args.includes(PRINTERS_FLAG)) {
    if (args.some((arg) => arg !== PRINTERS_FLAG && arg !== HTTP_FLAG)) {
      runtime.stderr('--printers can only be combined with --http.\n');
      return 2;
    }
    return runPrinters(args.includes(HTTP_FLAG), runtime);
  }
  if (args.includes(HTTP_FLAG)) {
    runtime.stderr('--http is only available with --printers.\n');
    return 2;
  }
  let session: LiveSession | undefined;
  if (args.includes(LIVE_FLAG)) {
    if (runtime.live === undefined) {
      runtime.stderr('Live X2D read-only support is unavailable in this runtime.\n');
      return 2;
    }
    const admission = runtime.live.admission();
    if (!admission.admitted) {
      runtime.stderr(`${admission.reason}\n`);
      return 2;
    }
    try {
      session = runtime.live.createSession(buildLiveConfig(takeLiveInputFromEnv(runtime.live.env), runtime.live.readFile));
    } catch (error) {
      // ServiceError texts name only a field or a fixed reason, never a value.
      runtime.stderr(`${error instanceof ServiceError ? error.message : 'Live X2D read-only configuration failed.'}\n`);
      return 2;
    }
  }
  const service = new PrinterService(undefined, {
    enableMockControls: args.includes('--enable-mock-controls'),
    enableMockCamera: args.includes('--enable-mock-camera'),
  }, session);
  const server = runtime.createServer(service);
  let released = false;
  // Idempotent: unregisters signal handlers and closes the server at most once, for shutdown and failed startup alike.
  // Returns false (after one bounded stderr line) when closing fails; error text is never forwarded.
  const release = async (): Promise<boolean> => {
    if (released) return true;
    released = true;
    try {
      runtime.offSignal('SIGINT', close);
      runtime.offSignal('SIGTERM', close);
    } catch { /* unregistering is best effort */ }
    try {
      await session?.close();
      await server.close();
      return true;
    } catch {
      runtime.stderr('MCP stdio shutdown failed.\n');
      return false;
    }
  };
  function close(): void {
    void release().then((closed) => { if (!closed) runtime.setExitCode(1); });
  }
  try {
    runtime.onSignal('SIGINT', close);
    runtime.onSignal('SIGTERM', close);
    await session?.start();
    const transport = runtime.createTransport();
    // Stdin EOF (the MCP host going away) closes the transport and fires onclose without any signal.
    // Chain behind a handler the transport already has, and release the live session exactly once
    // (release is idempotent, so a signal racing the EOF cannot double close). The SDK in turn chains
    // this handler when connecting.
    const priorOnClose = transport.onclose;
    transport.onclose = () => {
      try {
        priorOnClose?.();
      } catch { /* a failing earlier handler must not keep the live session open */ }
      close();
    };
    await server.connect(transport);
  } catch (error) {
    await release();
    runtime.stderr(error instanceof LiveSessionError ? `${error.message}\n` : 'MCP stdio startup failed.\n');
    return 1;
  }
  return 0;
}

// import.meta.main is true only for the process entry module, including extensionless and symlinked launches.
if (import.meta.main) {
  const code = await runCli(process.argv.slice(2));
  if (code !== 0) process.exitCode = code;
}
