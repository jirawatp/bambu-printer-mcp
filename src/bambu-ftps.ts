import { Client } from 'basic-ftp';
import { MQTT_USERNAME } from './bambu-link.js';

export const FTPS_PORT = 990;

export interface UploadTarget {
  host: string;
  serial: string;
  accessCode: string;
  caPem: string;
}

/** The parts of basic-ftp's Client this module uses; injectable for offline tests. */
export interface FtpClientLike {
  access(options: {
    host: string;
    port: number;
    user: string;
    password: string;
    secure: 'implicit';
    secureOptions: Record<string, unknown>;
  }): Promise<unknown>;
  ensureDir(path: string): Promise<void>;
  uploadFrom(source: string, toRemotePath: string): Promise<unknown>;
  close(): void;
}

export type FtpClientFactory = (timeoutMs: number) => FtpClientLike;

const realFactory: FtpClientFactory = (timeoutMs) => new Client(timeoutMs) as unknown as FtpClientLike;

const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

/** File names this uploader accepts: a letter or digit first, then letters, digits, dot, dash, underscore. */
export function isValidRemoteName(name: string): boolean {
  return REMOTE_NAME.test(name);
}

export class UploadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UploadError';
  }
}

/**
 * Upload one local file to the printer's storage over implicit FTPS (TCP 990), the path Bambu
 * Studio uses in LAN mode. TLS uses the same verification as MQTT: only the configured vendor CA,
 * with the printer serial as the expected hostname. basic-ftp reuses the control connection's TLS
 * session for the data connection, which the printer requires, and only accepts passive-mode data
 * connections to the same host.
 */
export async function uploadToPrinter(
  target: UploadTarget,
  localPath: string,
  remoteDir: string,
  remoteName: string,
  factory: FtpClientFactory = realFactory,
  timeoutMs = 120_000,
): Promise<string> {
  if (!isValidRemoteName(remoteName)) throw new UploadError('Invalid remote file name.');
  const client = factory(timeoutMs);
  const directory = remoteDir === '/' ? '/' : remoteDir.replace(/\/+$/, '');
  const remotePath = directory === '/' ? `/${remoteName}` : `${directory}/${remoteName}`;
  try {
    await client.access({
      host: target.host,
      port: FTPS_PORT,
      user: MQTT_USERNAME,
      password: target.accessCode,
      secure: 'implicit',
      secureOptions: {
        servername: target.serial,
        ca: [target.caPem],
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
      },
    });
    if (directory !== '/') await client.ensureDir(directory);
    await client.uploadFrom(localPath, remotePath);
    return remotePath;
  } catch {
    // The library's error text can include addresses or server replies; it is not forwarded.
    throw new UploadError('Uploading the file to the printer failed (FTPS on port 990). Check that LAN mode is on and the storage card is inserted.');
  } finally {
    try { client.close(); } catch { /* best effort */ }
  }
}
