import tls from 'node:tls';
import type { ChannelFactory } from './lan-session.js';

export type TlsConnect = typeof tls.connect;

/** OpenSSL / Node error codes that mean "the peer's certificate did not verify". */
const VERIFICATION_CODES: ReadonlySet<string> = new Set([
  'CERT_CHAIN_TOO_LONG',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REJECTED',
  'CERT_REVOKED',
  'CERT_SIGNATURE_FAILURE',
  'CERT_UNTRUSTED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_FORMAT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'HOSTNAME_MISMATCH',
  'INVALID_CA',
  'INVALID_PURPOSE',
  'PATH_LENGTH_EXCEEDED',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
  'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

/** True for any certificate-verification failure, including codes not listed above. */
export function isVerificationError(code: string | undefined): boolean {
  return code !== undefined && (VERIFICATION_CODES.has(code) || code.startsWith('CERT_') || code.startsWith('ERR_TLS_CERT'));
}

export interface TlsTarget {
  host: string;
  port: number;
  serverName: string;
  caPem: string;
}

export interface TlsHandlers {
  secure(): void;
  data(chunk: Uint8Array): void;
  closed(): void;
  failed(kind: 'tls-verify' | 'connect' | 'peer-closed'): void;
}

/** A raw verified TLS byte pipe. Callers decide which bytes may be written. */
export interface TlsPipe {
  write(bytes: Uint8Array): void;
  destroy(): void;
}

/**
 * Open a TLS connection with verification fixed on: only the supplied vendor CA is trusted (no
 * system roots), chain and hostname are verified with Node's default checker against the exact
 * device serial used as SNI. There is deliberately no option to relax any of this. Raw socket
 * errors are reduced to a closed set of kinds; their text, addresses and certificates are never
 * forwarded.
 */
export function openTlsPipe(target: TlsTarget, handlers: TlsHandlers, tlsConnect: TlsConnect = tls.connect): TlsPipe {
  const socket = tlsConnect({
    host: target.host,
    port: target.port,
    servername: target.serverName,
    ca: [target.caPem],
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
  });
  let secure = false;
  socket.once('secureConnect', () => {
    secure = true;
    handlers.secure();
  });
  socket.on('data', (chunk: Buffer) => { handlers.data(chunk); });
  socket.on('error', (error: NodeJS.ErrnoException) => {
    if (secure) handlers.failed('peer-closed');
    else handlers.failed(isVerificationError(error.code) ? 'tls-verify' : 'connect');
  });
  socket.on('close', () => { handlers.closed(); });
  return {
    write: (bytes) => { socket.write(bytes); },
    destroy: () => { socket.destroy(); },
  };
}

/** Channel factory for the subscribe-only observation engine; its writer accepts only branded codec frames. */
export function createTlsChannelFactory(tlsConnect: TlsConnect = tls.connect): ChannelFactory {
  return (target, handlers) => {
    const pipe = openTlsPipe(target, handlers, tlsConnect);
    return {
      write: (packet) => { pipe.write(packet); },
      destroy: () => { pipe.destroy(); },
    };
  };
}
