import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import type { CameraViewer } from './camera.js';

/** Large enough for a base64 model of up to 50 MiB plus the JSON-RPC envelope. */
export const MAX_BODY_BYTES = 72 * 1024 * 1024;

export interface HttpOptions {
  host: string;
  port: number;
  /** Shared secret: `Authorization: Bearer <token>` or the URL path /mcp/<token>. */
  token: string;
  createServer: () => McpServer;
  maxBodyBytes?: number;
  /**
   * Heavy MCP requests handled at once (model intake, print confirmation, camera snapshots, plan
   * preparation, and any body that is large or of unknown length while it is read); more get 503.
   * Small pause, stop and status requests never count, so they always get through.
   */
  maxConcurrent?: number;
  /** Camera viewer for a printer id, or null when it has none. Enables the /camera routes. */
  camera?: (printerId: string) => CameraViewer | null;
  /** A live camera stream ends after this long; the page reconnects by itself. */
  streamMaxMs?: number;
  onError?: (message: string) => void;
}

export interface RunningHttpServer {
  url: string;
  close(): Promise<void>;
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Constant-time token check over fixed-length digests. */
function tokenMatches(given: string | null, expected: Buffer): boolean {
  return given !== null && timingSafeEqual(digest(given), expected);
}

function presentedToken(request: IncomingMessage, path: string): { token: string | null; viaPath: boolean } {
  const pathToken = /^\/mcp\/([A-Za-z0-9_-]{1,256})\/?$/.exec(path)?.[1];
  if (pathToken !== undefined) return { token: pathToken, viaPath: true };
  const header = request.headers.authorization;
  const bearer = typeof header === 'string' ? /^Bearer\s+([A-Za-z0-9_-]{1,256})$/i.exec(header)?.[1] : undefined;
  return { token: bearer ?? null, viaPath: false };
}

function reply(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify({ error: message }));
}

/** Bodies up to this size, declared by Content-Length, are read without taking a slot. */
export const SMALL_BODY_BYTES = 64 * 1024;

/** Tools whose calls take a slot: they hold memory, run slicers, upload files or wait on a camera. */
export const HEAVY_TOOLS: ReadonlySet<string> = new Set(['submit_model', 'confirm_print_action', 'get_camera_snapshot', 'prepare_print', 'prepare_resume']);

/** True when the JSON-RPC message, or any message of a batch, calls a heavy tool. */
export function isHeavyRequest(parsedBody: unknown): boolean {
  const messages: unknown[] = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
  return messages.some((message) => {
    if (typeof message !== 'object' || message === null) return false;
    const { method, params } = message as { method?: unknown; params?: unknown };
    if (method !== 'tools/call' || typeof params !== 'object' || params === null) return false;
    const { name } = params as { name?: unknown };
    return typeof name === 'string' && HEAVY_TOOLS.has(name);
  });
}

function declaredSmall(request: IncomingMessage): boolean {
  const header = request.headers['content-length'];
  if (typeof header !== 'string' || !/^\d{1,9}$/.test(header)) return false;
  return Number(header) <= SMALL_BODY_BYTES;
}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > limit) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** Resolves on 'drain', or when the client is gone ('close' or 'error'), whichever comes first. */
function drained(response: ServerResponse): Promise<void> {
  if (response.destroyed) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => {
      response.off('drain', done);
      response.off('close', done);
      response.off('error', done);
      resolve();
    };
    response.once('drain', done);
    response.once('close', done);
    response.once('error', done);
  });
}

const CAMERA_PATH = /^\/camera\/([A-Za-z0-9_-]{1,256})\/([A-Za-z0-9_-]{1,64})(\/stream|\/snapshot\.jpg)?$/;

const PRIVATE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
});

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

/** The viewer page polls snapshot.jpg, which survives tunnels, sleeping phones and reconnects. */
function cameraPage(printerId: string, snapshotPath: string, nonce: string): string {
  const name = escapeHtml(printerId);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${name} camera</title>`
    + `<style nonce="${nonce}">body{margin:0;background:#111;color:#ccc;font:14px system-ui,sans-serif}img{display:block;width:100%;height:auto;background:#000;min-height:40vh}p{margin:8px 12px}</style></head>`
    + `<body><img id="view" alt="${name} camera"><p id="state">Connecting to the camera...</p>`
    + `<script nonce="${nonce}">(()=>{const view=document.getElementById('view'),state=document.getElementById('state'),path=${JSON.stringify(snapshotPath)};`
    + 'const next=()=>{if(document.hidden){setTimeout(next,1000);return;}const image=new Image();'
    + "image.onload=()=>{view.src=image.src;state.textContent='Live, '+new Date().toLocaleTimeString();setTimeout(next,400);};"
    + "image.onerror=()=>{state.textContent='No picture right now; retrying...';setTimeout(next,3000);};"
    + "image.src=path+'?t='+Date.now();};next();})();</script></body></html>";
}

async function serveCamera(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  expected: Buffer,
  camera: (printerId: string) => CameraViewer | null,
  streamMaxMs: number,
): Promise<void> {
  const match = CAMERA_PATH.exec(path);
  // Browsers cannot add an Authorization header to an image, so the camera routes take the token in the path only.
  if (match === null || !tokenMatches(match[1]!, expected)) return reply(response, match === null ? 404 : 401, match === null ? 'Not found.' : 'Unauthorized.');
  if ((request.method ?? 'GET') !== 'GET') return reply(response, 405, 'Only GET is supported here.');
  const printerId = match[2]!;
  const viewer = camera(printerId);
  if (viewer === null) return reply(response, 404, 'No camera for this printer.');
  if (match[3] === undefined) {
    const nonce = randomBytes(16).toString('base64');
    response.writeHead(200, {
      ...PRIVATE_HEADERS,
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'none'; img-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    });
    response.end(cameraPage(printerId, `${path}/snapshot.jpg`, nonce));
    return;
  }
  if (match[3] === '/snapshot.jpg') {
    let frame: { jpeg: Buffer; capturedAt: string };
    try {
      frame = await viewer.snapshot(10_000);
    } catch (error) {
      return reply(response, 503, error instanceof Error ? error.message : 'No picture.');
    }
    response.writeHead(200, { ...PRIVATE_HEADERS, 'content-type': 'image/jpeg', 'content-length': String(frame.jpeg.length), 'x-captured-at': frame.capturedAt });
    response.end(frame.jpeg);
    return;
  }
  streamCamera(response, viewer, streamMaxMs);
}

/** MJPEG for apps such as VLC: frames are skipped, never queued, while the client is slow. */
function streamCamera(response: ServerResponse, viewer: CameraViewer, streamMaxMs: number): void {
  let started = false;
  let waiting = false;
  let first: Buffer | null = null;
  const send = (jpeg: Buffer): void => {
    if (!started) {
      first = jpeg;
      return;
    }
    if (waiting || response.destroyed) return;
    const ok = response.write(Buffer.concat([
      Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`, 'ascii'),
      jpeg,
      Buffer.from('\r\n', 'ascii'),
    ]));
    if (!ok) {
      waiting = true;
      void drained(response).then(() => { waiting = false; });
    }
  };
  let unsubscribe: () => void;
  try {
    unsubscribe = viewer.subscribe(send);
  } catch (error) {
    reply(response, 503, error instanceof Error ? error.message : 'The camera is busy.');
    return;
  }
  // Cleared when the stream ends; the HTTP server's own shutdown closes open streams.
  const timer = setTimeout(() => { finish(); }, streamMaxMs);
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    unsubscribe();
    if (!response.destroyed && !response.writableEnded) response.end();
  };
  response.once('close', finish);
  response.writeHead(200, { ...PRIVATE_HEADERS, 'content-type': 'multipart/x-mixed-replace; boundary=frame' });
  started = true;
  if (first !== null) send(first);
}

/** The node:http server surface `startHttpServer` uses; injectable so tests never open a socket. */
export interface NodeServerLike {
  requestTimeout: number;
  once(event: 'error', listener: (error: Error) => void): unknown;
  off(event: 'error', listener: (error: Error) => void): unknown;
  listen(port: number, host: string, callback: () => void): unknown;
  address(): unknown;
  close(callback: () => void): unknown;
  closeAllConnections(): void;
}

export type RequestListener = (request: IncomingMessage, response: ServerResponse) => void;
export type NodeServerFactory = (listener: RequestListener) => NodeServerLike;

export interface HttpEndpoint {
  listener: RequestListener;
  close(): Promise<void>;
}

/**
 * The request handler behind `startHttpServer`. Only /mcp, /mcp/<token> and, when cameras are
 * configured, /camera/<token>/<printerId>[/stream|/snapshot.jpg] exist; every request must carry
 * the shared token, else it gets 401 (or 404 for other paths) without detail.
 */
export function createHttpEndpoint(options: Omit<HttpOptions, 'host' | 'port'>): HttpEndpoint {
  const expected = digest(options.token);
  const limit = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const handler = createMcpHandler(options.createServer, { maxRequestBodySize: limit });
  const maxConcurrent = options.maxConcurrent ?? 4;
  let active = 0;
  const listener: RequestListener = (request, response) => {
    let counted = false;
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (url.pathname.startsWith('/camera/') && options.camera !== undefined) {
        await serveCamera(request, response, url.pathname, expected, options.camera, options.streamMaxMs ?? 1_800_000);
        return;
      }
      if (url.pathname !== '/mcp' && !url.pathname.startsWith('/mcp/')) return reply(response, 404, 'Not found.');
      const { token } = presentedToken(request, url.pathname);
      if (!tokenMatches(token, expected)) return reply(response, 401, 'Unauthorized.');
      const takeSlot = (): boolean => {
        if (counted) return true;
        if (active >= maxConcurrent) return false;
        active += 1;
        counted = true;
        return true;
      };
      const method = request.method ?? 'GET';
      let body: Buffer | undefined;
      let parsedBody: unknown;
      if (method === 'POST') {
        const small = declaredSmall(request);
        if (!small && !takeSlot()) return reply(response, 503, 'Busy; try again shortly.');
        const read = await readBody(request, small ? SMALL_BODY_BYTES : limit);
        if (read === null) return reply(response, 413, 'Request body too large.');
        body = read;
        try {
          parsedBody = JSON.parse(read.toString('utf8'));
        } catch {
          return reply(response, 400, 'Body must be JSON.');
        }
        if (isHeavyRequest(parsedBody) && !takeSlot()) return reply(response, 503, 'Busy; try again shortly.');
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (value === undefined || name === 'authorization' || name === 'host') continue;
        headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      }
      const abort = new AbortController();
      response.on('close', () => { abort.abort(); });
      const webRequest = new Request('http://localhost/mcp', {
        method,
        headers,
        body: body === undefined ? null : new Uint8Array(body),
        signal: abort.signal,
      });
      const webResponse = await handler.fetch(webRequest, method === 'POST' ? { parsedBody } : undefined);
      const responseHeaders: Record<string, string> = {};
      webResponse.headers.forEach((value, name) => { responseHeaders[name] = value; });
      response.writeHead(webResponse.status, responseHeaders);
      if (webResponse.body === null) {
        response.end();
        return;
      }
      const reader = webResponse.body.getReader();
      try {
        for (;;) {
          if (response.destroyed) return;
          const { done, value } = await reader.read();
          if (done) break;
          if (!response.write(value)) await drained(response);
        }
      } finally {
        void reader.cancel().catch(() => undefined);
      }
      if (!response.destroyed) response.end();
    })().catch(() => {
      options.onError?.('An HTTP request failed.');
      if (!response.headersSent) reply(response, 500, 'Internal error.');
      else response.destroy();
    }).finally(() => {
      if (counted) active -= 1;
    });
  };
  return { listener, close: () => handler.close() };
}

const nodeServerFactory: NodeServerFactory = (listener) => http.createServer(listener);

/**
 * Serve the MCP server over Streamable HTTP for remote agents (for example a phone app reaching
 * this machine through a tunnel). Bind to the loopback address and publish it through a tunnel
 * that adds TLS; the token is the only access control.
 */
export async function startHttpServer(options: HttpOptions, createNodeServer: NodeServerFactory = nodeServerFactory): Promise<RunningHttpServer> {
  const endpoint = createHttpEndpoint(options);
  const server = createNodeServer(endpoint.listener);
  server.requestTimeout = 600_000;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port, options.host, () => { server.off('error', reject); resolve(); });
    });
  } catch (error) {
    await endpoint.close();
    throw error;
  }
  const address = server.address();
  const port = typeof address === 'object' && address !== null && 'port' in address && typeof address.port === 'number' ? address.port : options.port;
  return {
    url: `http://${options.host.includes(':') ? `[${options.host}]` : options.host}:${port}/mcp`,
    close: async () => {
      await endpoint.close();
      await new Promise<void>((resolve) => { server.close(() => { resolve(); }); server.closeAllConnections(); });
    },
  };
}
