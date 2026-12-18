/**
 * The complete set of requests this server can send to a printer. Each builder returns the JSON
 * object for the `device/<serial>/request` topic. There is deliberately no builder for raw G-code,
 * temperatures, motion, fans, lights, calibration, settings, firmware or the camera.
 *
 * Shapes follow community documentation of Bambu Lab's LAN MQTT interface (the vendor does not
 * publish it); firmware may reject or change them, which the control link reports as a failed ack.
 */

export type PrinterRequest =
  | { kind: 'pushall' }
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'stop' }
  | { kind: 'project_file'; job: ProjectFileJob };

export interface ProjectFileJob {
  /** Printer-side URL of the uploaded 3MF, for example file:///sdcard/part.gcode.3mf. */
  url: string;
  /** Uploaded file name, also used as the job name. */
  fileName: string;
  plate: number;
  md5: string;
  useAms: boolean;
  amsMapping: number[];
  bedLeveling: boolean;
  flowCalibration: boolean;
  vibrationCalibration: boolean;
  layerInspect: boolean;
  timelapse: boolean;
}

export function buildRequest(request: PrinterRequest, sequenceId: string): Record<string, unknown> {
  switch (request.kind) {
    case 'pushall':
      return { pushing: { sequence_id: sequenceId, command: 'pushall', version: 1, push_target: 1 } };
    case 'pause':
    case 'resume':
    case 'stop':
      return { print: { sequence_id: sequenceId, command: request.kind, param: '' } };
    case 'project_file': {
      const { job } = request;
      return {
        print: {
          sequence_id: sequenceId,
          command: 'project_file',
          param: `Metadata/plate_${job.plate}.gcode`,
          project_id: '0',
          profile_id: '0',
          task_id: '0',
          subtask_id: '0',
          subtask_name: job.fileName.replace(/\.gcode\.3mf$|\.3mf$/i, ''),
          file: job.fileName,
          url: job.url,
          md5: job.md5,
          timelapse: job.timelapse,
          bed_type: 'auto',
          bed_levelling: job.bedLeveling,
          flow_cali: job.flowCalibration,
          vibration_cali: job.vibrationCalibration,
          layer_inspect: job.layerInspect,
          use_ams: job.useAms,
          ams_mapping: job.amsMapping,
        },
      };
    }
  }
}
