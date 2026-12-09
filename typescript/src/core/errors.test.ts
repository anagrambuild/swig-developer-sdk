import { describe, expect, test } from 'bun:test';

import { SwigDeveloperSdkError } from './errors.js';

describe('SwigDeveloperSdkError', () => {
  test('falls back when the top-level gateway code is not a string', () => {
    const error = SwigDeveloperSdkError.fromResponse(
      new Response(null, { status: 503 }),
      { code: 14, message: 'upstream unavailable' },
    );

    expect(error.code).toBe('HTTP_503');
    expect(error.message).toBe('upstream unavailable');
    expect(error.grpcCode).toBe(14);
  });

  test('falls back when a nested gateway code is not a string', () => {
    const error = SwigDeveloperSdkError.fromResponse(
      new Response(null, { status: 400 }),
      { error: { code: 3, message: 'invalid argument' } },
    );

    expect(error.code).toBe('HTTP_400');
    expect(error.message).toBe('invalid argument');
    expect(error.grpcCode).toBe(3);
  });

  test("keeps the gRPC code of the gateway's error body", () => {
    const error = SwigDeveloperSdkError.fromResponse(
      new Response(null, { status: 400 }),
      { error_code: 'HTTP_400', code: 9, message: 'reason', details: [] },
    );

    expect(error.code).toBe('HTTP_400');
    expect(error.grpcCode).toBe(9);
    expect(error.details).toEqual([]);
  });

  test('has no gRPC code when the body names its code', () => {
    const error = SwigDeveloperSdkError.fromResponse(
      new Response(null, { status: 404 }),
      { code: 'NOT_FOUND', message: 'missing' },
    );

    expect(error.code).toBe('NOT_FOUND');
    expect(error.grpcCode).toBeUndefined();
  });
});
