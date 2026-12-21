/**
 * Detached read snapshots for SDK-owned plain data.
 *
 * `getInvoice` hands the same object graph to the in-memory cache and to every
 * coalesced caller of the request batcher. Without a copy boundary, one
 * consumer mutating its result silently rewrites what every later reader sees.
 *
 * {@link detachSnapshot} copies plain objects, arrays, typed arrays, and dates
 * (recursively, bigint-safe) so each consumer owns its own graph. Values
 * outside that boundary — class instances, functions, and other exotic objects
 * — are returned untouched rather than deep-copied.
 */

function cloneValue(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  const alreadyCloned = seen.get(value);
  if (alreadyCloned !== undefined) {
    return alreadyCloned;
  }

  if (value instanceof Date) {
    return new Date(value.getTime());
  }

  if (ArrayBuffer.isView(value)) {
    const view = value as unknown as { slice(start?: number, end?: number): unknown };
    if (typeof view.slice === 'function') {
      return view.slice();
    }
    return value;
  }

  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) {
      copy.push(cloneValue(item, seen));
    }
    return copy;
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype === Object.prototype || prototype === null) {
    const copy: Record<string, unknown> = {};
    seen.set(value, copy);
    for (const [key, nested] of Object.entries(value)) {
      copy[key] = cloneValue(nested, seen);
    }
    return copy;
  }

  return value;
}

/**
 * Return a detached deep copy of a plain-data value.
 *
 * Mutating the returned value never affects the input, and mutating the input
 * never affects an earlier copy. Bigints are copied by value and stay exact.
 */
export function detachSnapshot<T>(value: T): T {
  return cloneValue(value, new WeakMap()) as T;
}
