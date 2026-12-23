/**
 * Versioned JSON codec for persistent SDK state.
 *
 * The SDK persists two kinds of state as JSON: browser cache entries
 * (`Cache.saveToStorage`) and the offline operation queue
 * (`OfflineManager.saveQueue`). Both hold `bigint` invoice IDs and amounts,
 * which `JSON.stringify` refuses to serialize. This codec writes bigints as a
 * tagged decimal object and revives only that exact tagged shape, so:
 *
 * - bigints round-trip losslessly (no Number conversion, no precision loss),
 * - legacy payloads written before the tag existed stay readable,
 * - ordinary strings and numbers keep their existing JSON representation,
 * - a malformed tag can be detected per entry so one bad value never poisons
 *   the rest of the payload.
 */

/** Property that marks a JSON object as a serialized bigint. */
const BIGINT_TAG_KEY = '$ilnBigInt';

/** Tag format version; bumped if the tagged shape ever changes. */
const TAG_VERSION = 1;

/** Canonical decimal form: optional minus, no leading zeros, no fraction. */
const DECIMAL_PATTERN = /^-?(?:0|[1-9]\d*)$/;

/**
 * Thrown when a persisted value contains a bigint tag that cannot be revived
 * (unknown version, non-decimal payload, or a non-object tag). Callers that
 * decode multi-item payloads should catch this per item and skip it.
 */
export class StorageCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageCodecError';
  }
}

function isTagCarrier(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, BIGINT_TAG_KEY)
  );
}

function encodeBigInt(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') {
    return { [BIGINT_TAG_KEY]: { version: TAG_VERSION, decimal: value.toString() } };
  }
  return value;
}

function decodeBigInt(_key: string, value: unknown): unknown {
  if (!isTagCarrier(value)) {
    return value;
  }

  const tag = value[BIGINT_TAG_KEY];
  if (tag !== null && typeof tag === 'object' && !Array.isArray(tag)) {
    const version = (tag as Record<string, unknown>).version;
    const decimal = (tag as Record<string, unknown>).decimal;
    if (version === TAG_VERSION && typeof decimal === 'string' && DECIMAL_PATTERN.test(decimal)) {
      return BigInt(decimal);
    }
  }

  // Malformed tag: leave the raw object in place so the caller can skip just
  // this entry instead of losing the whole payload.
  return value;
}

/**
 * Serialize a value to JSON, encoding every `bigint` as a versioned tagged
 * decimal object. Values without bigints serialize exactly as `JSON.stringify`
 * would, which keeps legacy payloads byte-compatible.
 */
export function stringifyForStorage(value: unknown): string {
  return JSON.stringify(value, encodeBigInt);
}

/**
 * Parse a payload written by {@link stringifyForStorage}.
 *
 * Valid bigint tags are revived to `bigint`. Malformed tags are left as their
 * raw object so {@link assertNoMalformedTags} can reject only the containing
 * entry. Throws only when the payload is not valid JSON at all.
 */
export function parseFromStorage<T>(raw: string): T {
  return JSON.parse(raw, decodeBigInt) as T;
}

/**
 * Verify that a value decoded by {@link parseFromStorage} contains no
 * unrevived bigint tags. Throws {@link StorageCodecError} for the first
 * malformed tag found, leaving unrelated entries for the caller to keep.
 */
export function assertNoMalformedTags(value: unknown): void {
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item);
      }
      return;
    }

    if (node === null || typeof node !== 'object') {
      return;
    }

    if (isTagCarrier(node)) {
      throw new StorageCodecError('Malformed BigInt tag in persisted value.');
    }

    for (const nested of Object.values(node)) {
      walk(nested);
    }
  };

  walk(value);
}
