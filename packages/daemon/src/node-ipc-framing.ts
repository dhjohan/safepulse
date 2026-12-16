/**
 * Bounded NDJSON framing for `@safepulse/daemon/node-ipc`.
 *
 * Frames are single-line JSON values terminated by LF or CRLF. The byte limit
 * counts UTF-8 bytes before the terminator, exactly as the contract states, so
 * a frame at the limit is accepted and one byte over it is refused before JSON
 * parsing. Buffering is bounded by construction: chunks accumulate only the
 * current line, and the decoder fails as soon as the pending line proves it
 * must exceed the limit, even if the peer never sends a newline.
 *
 * Duplicate JSON object keys are malformed. `JSON.parse` would silently keep
 * the last value, which is precisely how a permissive parser could smuggle a
 * second `operation` or `args` past validation, so the raw text is scanned
 * for decoded duplicate keys before parsing.
 */

import { TextDecoder } from 'node:util';

import { daemonFailure, daemonOk, type DaemonResult } from './errors.js';
import { DAEMON_IPC_LIMITS } from './protocol.js';

/** Default maximum frame size in UTF-8 bytes, excluding the terminator. */
export const DAEMON_IPC_MAX_FRAME_BYTES = DAEMON_IPC_LIMITS.requestBytes;

const DEFAULT_MAX_FRAME_BYTES = DAEMON_IPC_LIMITS.requestBytes;

function framingFailure(field: string): DaemonResult<never> {
  return daemonFailure('E_DAEMON_PROTOCOL', 'the IPC frame is malformed', { field }, [
    'operator-action',
  ]);
}

/**
 * Decodes one JSON string token found by the duplicate-key scanner. Returns
 * null when the token is not a valid JSON string; the subsequent `JSON.parse`
 * is responsible for rejecting the frame in that case.
 */
function decodeJsonStringToken(token: string): string | null {
  try {
    const decoded: unknown = JSON.parse(token);
    return typeof decoded === 'string' ? decoded : null;
  } catch {
    return null;
  }
}

type DuplicateScanContext =
  | {
      readonly kind: 'object';
      readonly keys: Set<string>;
      expecting: 'key' | 'colon' | 'value' | 'comma';
    }
  | { readonly kind: 'array' };

/**
 * Scans syntactically plausible JSON text for a decoded key repeated within
 * one object. The scanner is iterative and stack-bounded by the frame size;
 * it does not need to validate the full grammar because `JSON.parse` runs
 * immediately afterwards on text this scan accepted structurally.
 */
function hasDuplicateJsonKey(text: string): boolean {
  const stack: DuplicateScanContext[] = [];
  let inString = false;
  let escaped = false;
  let stringStart = -1;

  const completeValueInParent = (): void => {
    const parent = stack.at(-1);
    if (parent?.kind === 'object' && parent.expecting === 'value') {
      parent.expecting = 'comma';
    }
  };

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === undefined) {
      continue;
    }
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        const token = text.slice(stringStart, index + 1);
        inString = false;
        const top = stack.at(-1);
        if (top?.kind === 'object' && top.expecting === 'key') {
          const key = decodeJsonStringToken(token);
          if (key !== null) {
            if (top.keys.has(key)) {
              return true;
            }
            top.keys.add(key);
          }
          top.expecting = 'colon';
        } else if (top?.kind === 'object' && top.expecting === 'value') {
          top.expecting = 'comma';
        }
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      escaped = false;
      stringStart = index;
      continue;
    }
    const top = stack.at(-1);
    if (char === '{') {
      stack.push({ kind: 'object', keys: new Set<string>(), expecting: 'key' });
    } else if (char === '[') {
      stack.push({ kind: 'array' });
    } else if (char === '}' || char === ']') {
      stack.pop();
      completeValueInParent();
    } else if (char === ':') {
      if (top?.kind === 'object' && top.expecting === 'colon') {
        top.expecting = 'value';
      }
    } else if (char === ',') {
      if (top?.kind === 'object') {
        top.expecting = 'key';
      }
    } else if (top?.kind === 'object' && top.expecting === 'value') {
      // A scalar value (number, true, false, null) completes the member; the
      // following string, if any, is the next key after a comma.
      top.expecting = 'comma';
    }
  }
  return false;
}

/** Options for {@link DaemonIpcFrameDecoder}. */
export interface DaemonIpcFrameDecoderOptions {
  /** Maximum UTF-8 bytes per frame, excluding the terminator. */
  readonly maxFrameBytes?: number;
}

/**
 * Incremental NDJSON decoder. Feed arbitrary socket chunks; each push returns
 * every complete frame value in order. The first framing failure latches: a
 * peer that desynchronizes the stream cannot resynchronize it, so later
 * pushes keep returning the same bounded failure until the decoder is dropped.
 */
export class DaemonIpcFrameDecoder {
  readonly #maxFrameBytes: number;
  readonly #chunks: Buffer[] = [];
  #pendingBytes = 0;
  #failure: DaemonResult<never> | null = null;
  readonly #textDecoder = new TextDecoder('utf-8', { fatal: true });

  constructor(options: DaemonIpcFrameDecoderOptions = {}) {
    const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes <= 0) {
      this.#maxFrameBytes = DEFAULT_MAX_FRAME_BYTES;
      this.#failure = framingFailure('maxFrameBytes');
      return;
    }
    this.#maxFrameBytes = maxFrameBytes;
  }

  /** Bytes buffered for the current incomplete frame. */
  get bufferedBytes(): number {
    return this.#pendingBytes;
  }

  /** True once a framing failure has latched. */
  get failed(): boolean {
    return this.#failure !== null;
  }

  push(chunk: Uint8Array): DaemonResult<readonly unknown[]> {
    if (this.#failure !== null) {
      return this.#failure;
    }
    const frames: unknown[] = [];
    let offset = 0;
    while (offset < chunk.length) {
      const newlineIndex = chunk.indexOf(0x0a, offset);
      if (newlineIndex === -1) {
        this.#chunks.push(Buffer.from(chunk.subarray(offset)));
        this.#pendingBytes += chunk.length - offset;
        // A pending line longer than the limit plus a possible CR proves the
        // finished frame will exceed the limit, whatever arrives next.
        if (this.#pendingBytes > this.#maxFrameBytes + 1) {
          return this.#fail(framingFailure('oversized'));
        }
        break;
      }
      const segment = chunk.subarray(offset, newlineIndex);
      const lineBytes =
        segment.length === 0 && this.#chunks.length === 0
          ? Buffer.alloc(0)
          : Buffer.concat([...this.#chunks, Buffer.from(segment)]);
      this.#chunks.length = 0;
      this.#pendingBytes = 0;
      const content =
        lineBytes.length > 0 && lineBytes[lineBytes.length - 1] === 0x0d
          ? lineBytes.subarray(0, lineBytes.length - 1)
          : lineBytes;
      if (content.length > this.#maxFrameBytes) {
        return this.#fail(framingFailure('oversized'));
      }
      const decoded = this.#decodeFrame(content);
      if (!decoded.ok) {
        return decoded;
      }
      frames.push(decoded.value);
      offset = newlineIndex + 1;
    }
    return daemonOk(frames);
  }

  /**
   * Signals end of stream. A non-empty pending line at EOF is an incomplete
   * frame and therefore a protocol failure, never a silently dropped value.
   */
  finish(): DaemonResult<readonly unknown[]> {
    if (this.#failure !== null) {
      return this.#failure;
    }
    if (this.#pendingBytes > 0) {
      return this.#fail(framingFailure('incomplete'));
    }
    return daemonOk([]);
  }

  #decodeFrame(content: Buffer): DaemonResult<unknown> {
    if (content.length === 0) {
      return this.#fail(framingFailure('frame'));
    }
    let text: string;
    try {
      text = this.#textDecoder.decode(content);
    } catch {
      return this.#fail(framingFailure('encoding'));
    }
    if (hasDuplicateJsonKey(text)) {
      return this.#fail(framingFailure('duplicate-key'));
    }
    try {
      const value: unknown = JSON.parse(text);
      return daemonOk(value);
    } catch {
      return this.#fail(framingFailure('json'));
    }
  }

  #fail(failure: DaemonResult<never>): DaemonResult<never> {
    this.#failure = failure;
    this.#chunks.length = 0;
    this.#pendingBytes = 0;
    return failure;
  }
}

/** Encodes one value as a single NDJSON frame including its LF terminator. */
export function encodeDaemonIpcFrame(value: unknown): DaemonResult<string> {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return framingFailure('encode');
  }
  try {
    return daemonOk(`${JSON.stringify(value)}\n`);
  } catch {
    return framingFailure('encode');
  }
}
