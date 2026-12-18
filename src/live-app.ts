import type { AppConfig } from './bambu-config.js';
import type { FtpClientFactory } from './bambu-ftps.js';
import { PrinterLink } from './bambu-link.js';
import type { PipeFactory } from './bambu-link.js';
import { CameraHub, jpegCameraSource, rtspsCameraSource } from './camera.js';
import type { ProxyStarter, Spawner } from './camera.js';
import type { LiveRuntime } from './live-server.js';
import { ModelStore } from './model-store.js';
import type { Runner } from './model-store.js';
import { Notifier } from './notifier.js';
import type { FetchLike } from './notifier.js';
import { PrintCoordinator } from './print-coordinator.js';
import { PrintWatcher } from './print-watcher.js';

export interface LiveSeams {
  pipeFactory?: PipeFactory;
  ftpFactory?: FtpClientFactory;
  fetch?: FetchLike;
  run?: Runner;
  startProxy?: ProxyStarter;
  spawn?: Spawner;
}

export interface LiveApp {
  runtime: LiveRuntime;
  close(): Promise<void>;
}

/** Wire links, model intake, notifications and print control from the operator config, and start the links. */
export function createLiveApp(config: AppConfig, seams: LiveSeams = {}): LiveApp {
  const links = config.printers.map((printer) => new PrinterLink({
    printer: { id: printer.id, model: printer.model, host: printer.host, serial: printer.serial, accessCode: printer.accessCode, caPem: printer.caPem },
    ...(seams.pipeFactory === undefined ? {} : { pipeFactory: seams.pipeFactory }),
  }));
  const notifier = new Notifier(config.notify, seams.fetch);
  const models = new ModelStore({ workDir: config.workDir, slicer: config.slicer, openscad: config.openscad, ...(seams.run === undefined ? {} : { run: seams.run }) });
  const printers = config.printers.map((printerConfig, index) => ({ config: printerConfig, link: links[index]! }));
  const watcher = new PrintWatcher(links, {
    notifier: notifier.configured ? notifier : null,
    language: config.notify.language,
    offlineAlertMs: config.notify.offlineAlertSeconds * 1_000,
  });
  const coordinator = new PrintCoordinator({
    printers,
    models,
    notifier: notifier.configured ? notifier : null,
    confirmation: config.confirmation,
    language: config.notify.language,
    onOwnerStop: (printerId, requested) => { watcher.noteOwnerStop(printerId, requested); },
    ...(seams.ftpFactory === undefined ? {} : { ftpFactory: seams.ftpFactory }),
  });
  const cameras = new Map<string, CameraHub>();
  for (const printer of config.printers) {
    if (printer.camera === null) continue;
    const target = { host: printer.host, serial: printer.serial, accessCode: printer.accessCode, caPem: printer.caPem };
    const source = printer.camera.source === 'jpeg'
      ? jpegCameraSource(target, seams.pipeFactory)
      : rtspsCameraSource(target, { ffmpeg: config.ffmpeg!, fps: printer.camera.fps, width: printer.camera.width }, {
        ...(seams.startProxy === undefined ? {} : { startProxy: seams.startProxy }),
        ...(seams.spawn === undefined ? {} : { spawn: seams.spawn }),
      });
    cameras.set(printer.id, new CameraHub(printer.id, source));
  }
  for (const link of links) link.start();
  return {
    runtime: { printers, models, coordinator, watcher, cameras },
    close: async () => {
      for (const camera of cameras.values()) camera.close();
      watcher.close();
      for (const link of links) link.stop();
      await watcher.settled();
    },
  };
}
