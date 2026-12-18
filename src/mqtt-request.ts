/**
 * MQTT 3.1.1 PUBLISH framing for the print-control link only (bambu-link.ts). Kept out of
 * mqtt-codec.ts on purpose: the subscribe-only observation engine imports that codec, and it must
 * have no way to build or pass a PUBLISH.
 */

declare const requestBrand: unique symbol;
/** A QoS 0 PUBLISH built by `encodeRequestPublish`. */
export type RequestPacket = Uint8Array & { readonly [requestBrand]: 'publish' };

const utf8 = new TextDecoder('utf-8', { fatal: true });
export const MAX_TOPIC_BYTES = 256;
export const MAX_REQUEST_BYTES = 65_536;

function remainingLength(length: number): Buffer {
  const bytes: number[] = [];
  let value = length;
  do {
    let digit = value % 128;
    value = Math.floor(value / 128);
    if (value > 0) digit |= 0x80;
    bytes.push(digit);
  } while (value > 0);
  return Buffer.from(bytes);
}

/** QoS 0, non-retained PUBLISH of one request payload to one literal topic (no wildcards). */
export function encodeRequestPublish(topic: string, payload: Uint8Array): RequestPacket {
  const topicBytes = Buffer.from(topic, 'utf8');
  if (topicBytes.length < 1 || topicBytes.length > MAX_TOPIC_BYTES || /[#+\u0000]/.test(topic)) throw new RangeError('topic');
  if (payload.length < 1 || payload.length > MAX_REQUEST_BYTES) throw new RangeError('payload');
  const length = Buffer.alloc(2);
  length.writeUInt16BE(topicBytes.length, 0);
  const body = Buffer.concat([length, topicBytes, payload]);
  return Buffer.concat([Buffer.from([0x30]), remainingLength(body.length), body]) as unknown as RequestPacket;
}

/**
 * The topic of a buffer that is exactly one QoS 0, non-retained, non-duplicate PUBLISH frame, or
 * null for anything else. The control link's write gate uses it to confirm that a request goes
 * only to that printer's own request topic.
 */
export function classifyRequestPublish(bytes: Uint8Array): string | null {
  if (bytes[0] !== 0x30) return null;
  let remaining = 0;
  let multiplier = 1;
  let index = 1;
  for (;;) {
    if (index > 4) return null;
    const digit = bytes[index];
    if (digit === undefined) return null;
    remaining += (digit & 0x7f) * multiplier;
    index += 1;
    if ((digit & 0x80) === 0) break;
    multiplier *= 128;
  }
  if (bytes.length !== index + remaining || remaining < 3) return null;
  const topicLength = (bytes[index]! << 8) | bytes[index + 1]!;
  if (topicLength < 1 || index + 2 + topicLength >= bytes.length) return null;
  try {
    return utf8.decode(bytes.subarray(index + 2, index + 2 + topicLength));
  } catch {
    return null;
  }
}
