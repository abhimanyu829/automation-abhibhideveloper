import { describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { REQUEST_ID_HEADER, REQUEST_ID_PATTERN } from '@saas/contracts';
import {
  requestIdMiddleware,
  resolveRequestId,
} from '../../src/common/middleware/request-id.middleware';
import { getRequestId } from '../../src/common/logging/request-context';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function runMiddleware(headers: Record<string, string | string[] | undefined>): {
  responseHeader: string | undefined;
  contextRequestId: string | undefined;
} {
  let responseHeader: string | undefined;
  let contextRequestId: string | undefined;
  const request = { headers } as unknown as Request;
  const response = {
    setHeader: (name: string, value: string) => {
      if (name === REQUEST_ID_HEADER) {
        responseHeader = value;
      }
    },
  } as unknown as Response;
  const next: NextFunction = () => {
    contextRequestId = getRequestId();
  };

  requestIdMiddleware(request, response, next);
  return { responseHeader, contextRequestId };
}

describe('request id resolution (P1-OBS)', () => {
  it('P1-OBS-001 keeps a well-formed inbound request id', () => {
    expect(resolveRequestId('abc123-def456')).toBe('abc123-def456');
  });

  it('P1-OBS-002 trims surrounding whitespace before accepting an id', () => {
    expect(resolveRequestId('  abc123-def456  ')).toBe('abc123-def456');
  });

  it('P1-OBS-003 generates a UUID when no id is supplied', () => {
    const generated = resolveRequestId(undefined);

    expect(generated).toMatch(UUID_V4);
    expect(REQUEST_ID_PATTERN.test(generated)).toBe(true);
  });

  it.each([
    ['too short', 'abc'],
    ['contains a space', 'abc def ghi'],
    ['contains a newline (log injection)', 'abcdefgh\nsecond-line'],
    ['contains a slash', 'abcdefgh/../../etc'],
    ['contains non-token characters', 'abc%00defgh'],
    ['is longer than 128 characters', 'a'.repeat(129)],
  ])('P1-OBS-004 replaces an inbound id that %s', (_label, inbound) => {
    const resolved = resolveRequestId(inbound);

    expect(resolved).not.toBe(inbound);
    expect(resolved).toMatch(UUID_V4);
  });

  it('P1-OBS-005 uses the first value when the header is repeated', () => {
    expect(resolveRequestId(['first-value-123', 'second-value-456'])).toBe('first-value-123');
  });

  it('P1-OBS-006 rejects a repeated header whose first value is invalid', () => {
    expect(resolveRequestId(['bad id', 'second-value-456'])).toMatch(UUID_V4);
  });

  it('P1-OBS-007 echoes the id actually used, even when the inbound value was replaced', () => {
    const { responseHeader } = runMiddleware({ [REQUEST_ID_HEADER]: 'nope nope' });

    expect(responseHeader).toBeDefined();
    expect(responseHeader).toMatch(UUID_V4);
  });

  it('P1-OBS-008 makes the request id available to downstream handlers', () => {
    const { responseHeader, contextRequestId } = runMiddleware({
      [REQUEST_ID_HEADER]: 'trace-123456',
    });

    expect(responseHeader).toBe('trace-123456');
    expect(contextRequestId).toBe('trace-123456');
  });

  it('P1-OBS-009 generates an id when the header is absent', () => {
    const { responseHeader, contextRequestId } = runMiddleware({});

    expect(responseHeader).toMatch(UUID_V4);
    expect(contextRequestId).toBe(responseHeader);
  });

  it('P1-OBS-010 leaves no request context behind after the request finishes', () => {
    runMiddleware({ [REQUEST_ID_HEADER]: 'trace-abcdefg' });

    expect(getRequestId()).toBeUndefined();
  });
});

describe('request id middleware wiring (P1-OBS, guard rail)', () => {
  it('P1-OBS-011 calls next exactly once', () => {
    const next = vi.fn();
    const response = { setHeader: vi.fn() } as unknown as Response;

    requestIdMiddleware(
      { headers: {} } as unknown as Request,
      response,
      next as unknown as NextFunction,
    );

    expect(next).toHaveBeenCalledTimes(1);
    expect(response.setHeader).toHaveBeenCalledTimes(1);
  });
});
