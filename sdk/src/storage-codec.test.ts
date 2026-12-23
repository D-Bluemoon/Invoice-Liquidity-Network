import { describe, it, expect } from 'vitest';
import {
  assertNoMalformedTags,
  parseFromStorage,
  stringifyForStorage,
  StorageCodecError,
} from './storage-codec';

describe('storage codec', () => {
  it('round-trips nested bigint values exactly', () => {
    const payload = {
      invoiceId: 42n,
      amount: 9007199254740993n,
      negative: -1n,
      nested: { ids: [1n, 2n, 3n] },
    };

    const decoded = parseFromStorage<typeof payload>(stringifyForStorage(payload));

    expect(decoded.invoiceId).toBe(42n);
    expect(decoded.amount).toBe(9007199254740993n);
    expect(decoded.negative).toBe(-1n);
    expect(decoded.nested.ids).toEqual([1n, 2n, 3n]);
    expect(typeof decoded.invoiceId).toBe('bigint');
  });

  it('keeps ordinary strings and numbers in their existing representation', () => {
    const payload = { id: 'invoice:1', count: 7, ratio: 1.5, flag: true, missing: null };
    const encoded = stringifyForStorage(payload);

    expect(encoded).toBe(JSON.stringify(payload));
    expect(parseFromStorage(encoded)).toEqual(payload);
  });

  it('still reads legacy payloads written without bigint tags', () => {
    const legacy = JSON.stringify([
      ['invoice:1', { value: { amount: '1000' }, expiresAt: 2, createdAt: 1 }],
    ]);

    const decoded = parseFromStorage<Array<[string, { value: { amount: string } }]>>(legacy);

    expect(decoded[0][0]).toBe('invoice:1');
    expect(decoded[0][1].value.amount).toBe('1000');
    expect(() => assertNoMalformedTags(decoded)).not.toThrow();
  });

  it('leaves malformed tags detectable instead of reviving them', () => {
    const malformed = JSON.stringify({
      bad: { $ilnBigInt: { version: 1, decimal: 'not-a-number' } },
    });

    const decoded = parseFromStorage<{ bad: unknown }>(malformed);

    expect(decoded.bad).toEqual({ $ilnBigInt: { version: 1, decimal: 'not-a-number' } });
    expect(() => assertNoMalformedTags(decoded)).toThrow(StorageCodecError);
  });

  it('does not treat plain objects as malformed tags', () => {
    expect(() => assertNoMalformedTags({ a: 1, b: 'x', c: [{ d: 2n }] })).not.toThrow();
  });

  it('throws only when the payload is not valid JSON', () => {
    expect(() => parseFromStorage('{not json')).toThrow();
  });
});
