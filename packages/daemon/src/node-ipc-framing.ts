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
    // Whitespace carries no structure; skipping it explicitly keeps the state
    // machine from reaching the scalar-value branch on it.
    if (char === ' ' || char === '\t' || char === '\r' || char === '\n') {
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
 * The ceiling for complete-but-unaccepted frames the bounded decode path
 * retains between pushes. Four maximum-size frames of backlog is far beyond
 * any legitimate pipeline burst; a chunk that would retain more than this is
 * a flood faster than the consumer can drain, and fails closed instead of
 * growing decoder memory without bound.
 */
export const DAEMON_IPC_MAX_RETAINED_BYTES = 4 * DAEMON_IPC_LIMITS.requestBytes;

/** Result of a bounded push: accepted frames plus whether bytes remain. */
export interface DaemonIpcBoundedPushResult {
  readonly frames: readonly unknown[];
  /** True when bytes remain buffered for the next push or flush. */
  readonly hasRemainder: boolean;
}

/**
 * Incremental NDJSON decoder. Feed arbitrary socket chunks; each push returns
 * every complete frame value in order. The first framing failure latches: a
 * peer that desynchronizes the stream cannot resynchronize it, so later
 * pushes keep returning the same bounded failure until the decoder is dropped.
 *
 * A decoder instance uses either the unbounded `push`/`finish` pair or the
 * bounded `pushBounded`/`flushBounded` pair, never both: the bounded path
 * keeps unaccepted complete frames in a separate, byte-capped remainder so a
 * consumer with a frame budget can stop accepting work without dropping or
 * failing any frame.
 */
export class DaemonIpcFrameDecoder {
  readonly #maxFrameBytes: number;
  readonly #chunks: Buffer[] = [];
  #pendingBytes = 0;
  #retained: Buffer = Buffer.alloc(0);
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
        // A pending line longer than the limit plus a possible CR proves the
        // finished frame will exceed the limit, whatever arrives next. Prove
        // it before copying the remainder so a flood fails without a large
        // transient allocation.
        if (this.#pendingBytes + (chunk.length - offset) > this.#maxFrameBytes + 1) {
          return this.#fail(framingFailure('oversized'));
        }
        this.#chunks.push(Buffer.from(chunk.subarray(offset)));
        this.#pendingBytes += chunk.length - offset;
        break;
      }
      const segment = chunk.subarray(offset, newlineIndex);
      // Same proof before the concatenation copy: pending plus this segment
      // already proves the line over the limit when it exceeds it by one.
      if (this.#pendingBytes + segment.length > this.#maxFrameBytes + 1) {
        return this.#fail(framingFailure('oversized'));
      }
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

  /** True when the retained remainder holds at least one complete frame. */
  get retainedHasCompleteFrame(): boolean {
    return this.#retained.includes(0x0a);
  }

  /**
   * Decodes at most `maxFrames` complete frames from the chunk, keeping any
   * leftover bytes (complete frames and a possible partial line) in a
   * byte-capped remainder for the next push or flush. This is how a consumer
   * with a frame budget stops accepting work without dropping frames: the
   * excess waits in the remainder instead of piling up in the queue.
   */
  pushBounded(chunk: Uint8Array, maxFrames: number): DaemonResult<DaemonIpcBoundedPushResult> {
    if (this.#failure !== null) {
      return this.#failure;
    }
    if (!Number.isSafeInteger(maxFrames) || maxFrames < 0) {
      return this.#fail(framingFailure('maxFrames'));
    }
    // Bound the work before concatenating: the retained tail is at most
    // DAEMON_IPC_MAX_RETAINED_BYTES and the loop below can accept at most
    // maxFrames frames of at most maxFrameBytes + newline bytes each, so any
    // chunk larger than the sum is a flood, not a legitimate burst. Reject it
    // before allocating, not after.
    const maxInputBytes = DAEMON_IPC_MAX_RETAINED_BYTES + maxFrames * (this.#maxFrameBytes + 2);
    if (this.#retained.length + chunk.length > maxInputBytes) {
      return this.#fail(framingFailure('oversized'));
    }
    const data: Uint8Array =
      chunk.length === 0
        ? this.#retained
        : this.#retained.length === 0
          ? chunk
          : Buffer.concat([this.#retained, Buffer.from(chunk)]);
    const frames: unknown[] = [];
    let offset = 0;
    while (offset < data.length && frames.length < maxFrames) {
      const newlineIndex = data.indexOf(0x0a, offset);
      if (newlineIndex === -1) {
        break;
      }
      const segment = data.subarray(offset, newlineIndex);
      const content =
        segment.length > 0 && segment[segment.length - 1] === 0x0d
          ? segment.subarray(0, segment.length - 1)
          : segment;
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
    // The remainder is what a later push or flush will see; capping it here
    // is what bounds decoder memory for a consumer that stopped accepting.
    if (data.length - offset > DAEMON_IPC_MAX_RETAINED_BYTES) {
      return this.#fail(framingFailure('oversized'));
    }
    // Same proof as the unbounded path, on the retained tail: a partial line
    // longer than the limit plus a possible CR proves the finished frame will
    // exceed the limit, whatever arrives next. The last LF in the data is at
    // or before the accepted boundary, so the tail is exactly what follows it.
    const tailStart = data.lastIndexOf(0x0a) + 1;
    if (data.length - tailStart > this.#maxFrameBytes + 1) {
      return this.#fail(framingFailure('oversized'));
    }
    this.#retained = offset === data.length ? Buffer.alloc(0) : Buffer.from(data.subarray(offset));
    return daemonOk({ frames, hasRemainder: offset < data.length });
  }

  /** Drains up to `maxFrames` retained frames; see {@link pushBounded}. */
  flushBounded(maxFrames: number): DaemonResult<DaemonIpcBoundedPushResult> {
    return this.pushBounded(Buffer.alloc(0), maxFrames);
  }

  /**
   * Signals end of stream. A non-empty pending line at EOF is an incomplete
   * frame and therefore a protocol failure, never a silently dropped value.
   * On the bounded path a non-empty remainder likewise means frames were
   * accepted but never delivered, which end of stream must not hide.
   */
  finish(): DaemonResult<readonly unknown[]> {
    if (this.#failure !== null) {
      return this.#failure;
    }
    if (this.#pendingBytes > 0 || this.#retained.length > 0) {
      return this.#fail(framingFailure('incomplete'));
    }
    return daemonOk([]);
  }

  #decodeFrame(content: Uint8Array): DaemonResult<unknown> {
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
    this.#retained = Buffer.alloc(0);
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
