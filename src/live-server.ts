import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { PrinterConfig } from './bambu-config.js';
import { FAILURE_TEXT } from './bambu-link.js';
import type { LinkSnapshot } from './bambu-link.js';
import { CameraError } from './camera.js';
import type { CameraViewer } from './camera.js';
import { ServiceError } from './domain.js';
import type { ModelStore } from './model-store.js';
import type { PrintCoordinator } from './print-coordinator.js';
import type { PrintWatcher } from './print-watcher.js';

/** Everything the real-printer MCP surface needs. */
export interface LiveRuntime {
  printers: { config: PrinterConfig; link: { snapshot(): LinkSnapshot } }[];
  models: ModelStore;
  coordinator: PrintCoordinator;
  watcher: PrintWatcher;
  /** Camera of each printer that has one configured. */
  cameras: ReadonlyMap<string, CameraViewer>;
}

const printerId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

function failure(error: unknown): CallToolResult {
  const output = error instanceof ServiceError
    ? { code: error.code, message: error.message }
    : error instanceof CameraError
      ? { code: 'LIVE_UNAVAILABLE', message: error.message }
      : { code: 'INTERNAL_ERROR', message: 'The operation failed.' };
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output };
}

async function result(operation: () => unknown | Promise<unknown>): Promise<CallToolResult> {
  try {
    const output = { result: await operation() };
    return { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output };
  } catch (error) {
    return failure(error);
  }
}

function describe(config: PrinterConfig, snapshot: LinkSnapshot): Record<string, unknown> {
  return {
    printerId: config.id,
    model: config.model,
    connection: snapshot.connection,
    problem: snapshot.lastFailure === null || snapshot.connection === 'online' ? null : FAILURE_TEXT[snapshot.lastFailure],
    fresh: snapshot.fresh,
    statusAgeSeconds: snapshot.ageMs === null ? null : Math.round(snapshot.ageMs / 1000),
    status: snapshot.status,
    note: 'Bambu LAN protocol as documented by the community; values are what the printer reports.',
  };
}

/**
 * MCP tools for real printers on the owner's LAN: status, model intake, print with owner
 * confirmation, pause/resume/stop and recent print events. No tool accepts an address,
 * credential, file path, URL or raw printer command.
 */
export function createLiveServer(runtime: LiveRuntime): McpServer {
  const ids = runtime.printers.map((printer) => printer.config.id).join(', ');
  const server = new McpServer({ name: 'bambu-printer-mcp', version: '0.1.0' }, {
    instructions: `Controls the owner's Bambu Lab printers (${ids}) on their home network. `
      + 'Typical flow: get_printer_status, submit_model (OpenSCAD source, STL, 3MF or an already sliced .gcode.3mf), '
      + 'prepare_print, then ask the owner for the 6-digit code pushed to their phone and call confirm_print_action. '
      + 'Never invent or guess a code. Before printing, remind the owner to clear the build plate. '
      + 'Use pause_print or stop_print at once if the owner reports a problem. get_print_events lists finished, failed and paused prints. '
      + 'get_camera_snapshot returns a current camera picture to check the first layers or a finished print.',
  });
  const find = (id: string) => {
    const printer = runtime.printers.find((candidate) => candidate.config.id === id);
    if (printer === undefined) throw new ServiceError('PRINTER_NOT_FOUND', `Unknown printer. Configured printers: ${ids}.`);
    return printer;
  };

  server.registerTool('list_printers', {
    description: 'List the configured printers with connection state and current print status.',
    inputSchema: z.strictObject({}), annotations: read,
  }, () => result(() => runtime.printers.map((printer) => describe(printer.config, printer.link.snapshot()))));

  server.registerTool('get_printer_status', {
    description: 'Current state (idle, preparing, printing, paused, finished, failed), progress %, remaining time, layer, temperatures, job name and any printer error or HMS code.',
    inputSchema: z.strictObject({ printerId }), annotations: read,
  }, ({ printerId: id }) => result(() => {
    const printer = find(id);
    return describe(printer.config, printer.link.snapshot());
  }));

  server.registerTool('submit_model', {
    description: 'Send a model to the print server. format: "openscad" (content is OpenSCAD source text), '
      + '"stl" or "3mf" (content is base64; sliced on the server if a slicer is configured), or "gcode.3mf" (base64 of a file already sliced for the target printer). '
      + 'Returns a modelId and whether it is ready to print.',
    inputSchema: z.strictObject({
      name: z.string().min(1).max(80),
      format: z.enum(['openscad', 'stl', '3mf', 'gcode.3mf']),
      content: z.string().min(1).max(70_000_000),
    }),
    annotations: write,
  }, (input) => result(() => runtime.models.submit(input)));

  server.registerTool('list_models', {
    description: 'List models submitted since the server started, with slicing results.',
    inputSchema: z.strictObject({}), annotations: read,
  }, () => result(() => runtime.models.list()));

  server.registerTool('prepare_print', {
    description: 'Check the printer and the sliced model, then create a 5-minute print plan. By default a 6-digit code is pushed to the owner\'s phone; '
      + 'nothing reaches the printer until confirm_print_action is called with that code.',
    inputSchema: z.strictObject({
      printerId,
      modelId: z.string().uuid(),
      plate: z.number().int().min(1).max(999).optional(),
      useAms: z.boolean().optional(),
      amsMapping: z.array(z.number().int().min(-1).max(255)).max(32).optional(),
      bedLeveling: z.boolean().optional(),
      timelapse: z.boolean().optional(),
    }),
    annotations: write,
  }, (input) => result(() => runtime.coordinator.preparePrint(input)));

  server.registerTool('prepare_resume', {
    description: 'Create a plan to resume a paused print. Like printing, it needs the owner\'s code before anything is sent.',
    inputSchema: z.strictObject({ printerId }), annotations: write,
  }, ({ printerId: id }) => result(() => runtime.coordinator.prepareResume({ printerId: id })));

  server.registerTool('confirm_print_action', {
    description: 'Carry out a prepared print or resume plan. code is the 6-digit code from the owner\'s notification (omit only if the server uses agent confirmation). '
      + 'For a print this uploads the file to the printer and starts it.',
    inputSchema: z.strictObject({ planId: z.string().uuid(), code: z.string().regex(/^\d{6}$/).optional() }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, (input) => result(() => runtime.coordinator.confirm(input)));

  server.registerTool('pause_print', {
    description: 'Pause the current print immediately.',
    inputSchema: z.strictObject({ printerId }), annotations: write,
  }, ({ printerId: id }) => result(() => runtime.coordinator.pause(id)));

  server.registerTool('stop_print', {
    description: 'Stop (cancel) the current print immediately. It cannot be resumed afterwards.',
    inputSchema: z.strictObject({ printerId }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, ({ printerId: id }) => result(() => runtime.coordinator.stop(id)));

  server.registerTool('get_print_events', {
    description: 'Recent print events (started, finished, failed, paused, printer errors, lost connection), oldest first. Pass afterId to get only newer ones.',
    inputSchema: z.strictObject({ printerId: printerId.optional(), afterId: z.number().int().min(0).optional() }),
    annotations: read,
  }, ({ printerId: id, afterId }) => result(() => runtime.watcher.events(afterId ?? 0, id)));

  server.registerTool('get_camera_snapshot', {
    description: 'A current JPEG picture from the printer camera, for checking print quality (first layer, spaghetti, finished part). Read-only; it cannot change any camera setting.',
    inputSchema: z.strictObject({ printerId }), annotations: read,
  }, async ({ printerId: id }) => {
    try {
      find(id);
      const camera = runtime.cameras.get(id);
      if (camera === undefined) throw new ServiceError('CAPABILITY_UNAVAILABLE', `Printer ${id} has no camera configured (add a "camera" section to it in the printer config).`);
      const frame = await camera.snapshot(12_000);
      const output = { result: { printerId: id, capturedAt: frame.capturedAt, bytes: frame.jpeg.length } };
      return {
        content: [{ type: 'image', data: frame.jpeg.toString('base64'), mimeType: 'image/jpeg' }, { type: 'text', text: JSON.stringify(output) }],
        structuredContent: output,
      };
    } catch (error) {
      return failure(error);
    }
  });

  return server;
}
