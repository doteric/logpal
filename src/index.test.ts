import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Context as LambdaContext } from 'aws-lambda';
import LogPal from './index.js';

const createLambdaContext = (
  overrides: Partial<LambdaContext> = {},
): LambdaContext => ({
  callbackWaitsForEmptyEventLoop: false,
  functionName: 'test-function',
  functionVersion: '$LATEST',
  invokedFunctionArn:
    'arn:aws:lambda:us-east-1:123456789012:function:test-function',
  memoryLimitInMB: '128',
  awsRequestId: 'test-request',
  logGroupName: '/aws/lambda/test-function',
  logStreamName: 'test-stream',
  getRemainingTimeInMillis: () => 1000,
  done: vi.fn(),
  fail: vi.fn(),
  succeed: vi.fn(),
  ...overrides,
});

const createOutput = () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});

const readLog = (
  output: ReturnType<typeof createOutput>,
  level: 'info' | 'warn' | 'error',
  index = 0,
) => {
  const serialized = output[level].mock.calls[index]?.[0];
  if (typeof serialized !== 'string') {
    throw new Error('Expected a serialized log entry');
  }
  return JSON.parse(serialized);
};

describe('LogPal full functionality', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([undefined, null, 'true', 1])(
    'requires an explicit boolean validation choice, rejecting %s',
    (validateOutput) => {
      expect(() =>
        Reflect.construct(LogPal, [
          {
            eventType: 'test',
            format: 'action-v1',
            validateOutput,
          },
        ]),
      ).toThrow('validateOutput must be explicitly set to true or false');
    },
  );

  it('requires the validation choice in TypeScript', () => {
    if (false) {
      // @ts-expect-error Callers must choose whether to validate output.
      new LogPal({ eventType: 'test', format: 'action-v1' });
    }
  });

  it('logs the effective instance configuration during initialization', () => {
    const output = createOutput();
    new LogPal({
      validateOutput: true,
      eventType: 'account-operation',
      format: 'action-v1',
      sampling: { info: 0.2 },
      logger: output,
    });

    expect(readLog(output, 'info')).toEqual({
      eventType: 'logpal-init',
      logpal: {
        eventType: 'account-operation',
        format: 'action-v1',
        validateOutput: true,
        sampling: { error: 1, warn: 1, info: 0.2 },
      },
    });
  });

  it('can disable the initialization log', () => {
    const output = createOutput();
    new LogPal({
      validateOutput: true,
      eventType: 'account-operation',
      format: 'action-v1',
      logInitialization: false,
      logger: output,
    });

    expect(output.info).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'samples the same request consistently across services (validation %s)',
    (validateOutput) => {
      const random = vi.spyOn(Math, 'random');
      for (const [eventType, randomValue] of Object.entries({
        gateway: 0,
        accounts: 0.999,
      })) {
        random.mockReturnValue(randomValue);
        const output = createOutput();
        const logpal = new LogPal({
          eventType,
          format: 'action-v1',
          validateOutput,
          sampling: { info: 0.2, warn: 0.2 },
          logInitialization: false,
          logger: output,
        });

        for (const requestId of ['request-1', 'request-2', 'request-1']) {
          logpal.event({ requestId }, () => {
            logpal.addData({ context: { service: eventType } });
          });
          logpal.event({ requestId }, () => {
            logpal.addIssue({ type: 'warning', issue: 'Slow response' });
          });
        }

        expect(output.info).toHaveBeenCalledTimes(2);
        expect(output.warn).toHaveBeenCalledTimes(2);
        for (const index of [0, 1]) {
          expect(readLog(output, 'info', index)).toMatchObject({
            eventType,
            requestId: 'request-1',
          });
          expect(readLog(output, 'warn', index)).toMatchObject({
            eventType,
            requestId: 'request-1',
          });
        }
      }
      expect(random).not.toHaveBeenCalled();
    },
  );

  it('creates an HTTP logger and emits complete and invalid events', async () => {
    const output = createOutput();
    const logpal = new LogPal({
      validateOutput: true,
      eventType: 'http-request',
      format: 'httpRequest-v1',
      logger: output,
    });

    await logpal.event({ requestId: 'request-complete' }, async () => {
      logpal.addData({
        request: {
          path: '/users',
          method: 'GET',
          headers: { accept: 'application/json' },
          query: { page: '1' },
        },
        response: {
          statusCode: 200,
          durationMs: 18,
          headers: { 'content-type': 'application/json' },
        },
      });
    });

    await logpal.event({ requestId: 'request-incomplete' }, async () => {
      logpal.addData({
        request: { path: '/users' },
        response: { statusCode: 503 },
      });
    });

    expect(readLog(output, 'info')).toMatchObject({
      eventType: 'logpal-init',
      logpal: { format: 'httpRequest-v1' },
    });

    expect(readLog(output, 'info', 1)).toEqual({
      eventType: 'http-request',
      requestId: 'request-complete',
      issues: [],
      externalCalls: [],
      request: {
        path: '/users',
        method: 'GET',
        headers: { accept: 'application/json' },
        query: { page: '1' },
      },
      response: {
        statusCode: 200,
        durationMs: 18,
        headers: { 'content-type': 'application/json' },
      },
    });

    expect(readLog(output, 'info', 2)).toEqual({
      eventType: 'http-request',
      requestId: 'request-incomplete',
      issues: [],
      externalCalls: [],
      request: { path: '/users' },
      response: { statusCode: 503 },
      _logpal: {
        issues: [
          {
            type: 'error',
            issue: { path: 'request.method', code: 'invalid_type' },
          },
          {
            type: 'error',
            issue: { path: 'response.durationMs', code: 'invalid_type' },
          },
        ],
      },
    });
  });

  it('accepts generic context with the action format', async () => {
    const output = createOutput();
    const logpal = new LogPal({
      validateOutput: true,
      eventType: 'summary-log',
      format: 'action-v1',
      logger: output,
    });

    await logpal.event({ requestId: 'request-action' }, async () => {
      logpal.addData({ context: { operation: 'transform', customField: 1 } });
      logpal.addAction({ name: 'Data transformed' });
      if (false) {
        // @ts-expect-error Action context must be a record inferred from the Zod schema.
        logpal.addData({ context: 42 });
      }
    });

    expect(readLog(output, 'info', 1)).toEqual({
      eventType: 'summary-log',
      requestId: 'request-action',
      issues: [],
      externalCalls: [],
      actions: [
        {
          name: 'Data transformed',
          number: 1,
          timestamp: expect.any(String),
        },
      ],
      context: { operation: 'transform', customField: 1 },
    });
  });

  it('rejects Lambda-specific fields in the action format', async () => {
    const output = createOutput();
    const logpal = new LogPal({
      validateOutput: true,
      eventType: 'summary-log',
      format: 'action-v1',
      logger: output,
    });

    await logpal.event({ requestId: 'request-invalid-action' }, async () => {
      logpal.addData({
        // @ts-expect-error The schema does not allow unknown top-level fields.
        functionName: 'handler',
      });
    });

    expect(readLog(output, 'info', 1)).toEqual({
      eventType: 'summary-log',
      requestId: 'request-invalid-action',
      issues: [],
      externalCalls: [],
      functionName: 'handler',
      _logpal: {
        issues: [
          {
            type: 'error',
            issue: { path: 'functionName', code: 'unrecognized_keys' },
          },
        ],
      },
    });
  });

  it('infers data fields from a caller-provided Zod schema', async () => {
    const output = createOutput();
    const format = z.object({
      operation: z.object({ name: z.string() }),
    });
    const logpal = new LogPal({
      validateOutput: true,
      eventType: 'custom-event',
      format,
      logger: output,
    });

    await logpal.event({ requestId: 'request-custom' }, async () => {
      logpal.addData({ operation: { name: 'created' } });
      if (false) {
        // @ts-expect-error The custom schema requires a string operation name.
        logpal.addData({ operation: { name: 7 } });
      }
    });

    expect(readLog(output, 'info', 1)).toEqual({
      eventType: 'custom-event',
      requestId: 'request-custom',
      issues: [],
      externalCalls: [],
      operation: { name: 'created' },
    });
  });

  it('records and rethrows handler errors', async () => {
    const output = createOutput();
    const logpal = new LogPal({
      validateOutput: true,
      eventType: 'summary-log',
      format: 'action-v1',
      logger: output,
    });

    await expect(
      logpal.event({ requestId: 'request-error' }, async () => {
        throw new Error('handler failed');
      }),
    ).rejects.toThrow('handler failed');

    expect(readLog(output, 'error')).toEqual({
      eventType: 'summary-log',
      requestId: 'request-error',
      issues: [
        {
          type: 'fatal',
          issue: {
            code: 'unhandled-error',
            message: 'handler failed',
            details: expect.objectContaining({ name: 'Error' }),
          },
        },
      ],
      externalCalls: [],
    });
  });

  it('tracks finished and unfinished external calls', async () => {
    const output = createOutput();
    const logpal = new LogPal({
      validateOutput: true,
      eventType: 'summary-log',
      format: 'action-v1',
      logInitialization: false,
      logger: output,
    });

    await logpal.event({ requestId: 'request-external-call' }, async () => {
      const accountsCall = logpal.initExternalCall({
        url: 'https://accounts.example.com',
        method: 'POST',
      });
      accountsCall.finish({
        statusCode: 200,
        custom: { accountId: 'account-1' },
      });
      logpal.initExternalCall({
        url: 'https://cache.example.com',
        method: 'GET',
      });
    });

    expect(readLog(output, 'info').externalCalls).toEqual([
      {
        url: 'https://accounts.example.com',
        method: 'POST',
        status: 'finished',
        statusCode: 200,
        custom: { accountId: 'account-1' },
        durationMs: expect.any(Number),
      },
      {
        url: 'https://cache.example.com',
        method: 'GET',
        status: 'started',
      },
    ]);
  });

  it('logs attempted changes after an event has finalized', async () => {
    const output = createOutput();
    const logpal = new LogPal({
      validateOutput: true,
      eventType: 'summary-log',
      format: 'action-v1',
      logInitialization: false,
      logger: output,
    });

    expect(() =>
      logpal.event({ requestId: 'request-after-final' }, () => {
        logpal.finalize();
        logpal.addData({ context: { operation: 'late-call' } });
      }),
    ).toThrow('Cannot modify a finalized LogPal event');

    expect(readLog(output, 'error')).toEqual({
      eventType: 'logpal-call-after-finalization',
      id: 'request-after-final',
      logpal: {
        eventType: 'summary-log',
        call: 'addData',
        data: { context: { operation: 'late-call' } },
      },
    });
  });

  it.each([true, false])(
    'applies schema parsing only when validateOutput is true (%s)',
    (validateOutput) => {
      const output = createOutput();
      const format = z.object({
        operation: z.string().transform((value) => value.toUpperCase()),
        source: z.string().default('app'),
      });
      const parse = vi.spyOn(format, 'safeParse');
      const logpal = new LogPal({
        eventType: 'custom',
        format,
        validateOutput,
        logInitialization: false,
        logger: output,
      });

      logpal.event({}, () => {
        logpal.addData({ operation: 'created' });
        logpal.finalize();
      });

      expect(output.info).toHaveBeenCalledTimes(1);
      expect(parse).toHaveBeenCalledTimes(validateOutput ? 1 : 0);
      expect(readLog(output, 'info')).toEqual({
        eventType: 'custom',
        operation: validateOutput ? 'CREATED' : 'created',
        ...(validateOutput ? { source: 'app' } : {}),
        issues: [],
        externalCalls: [],
      });
    },
  );

  it('emits incomplete data without diagnostics when validation is disabled', () => {
    const output = createOutput();
    const logpal = new LogPal({
      eventType: 'http-request',
      format: 'httpRequest-v1',
      validateOutput: false,
      logInitialization: false,
      logger: output,
    });

    logpal.event({}, () => {
      logpal.addData({ request: { path: '/users' } });
    });

    expect(readLog(output, 'info')).toEqual({
      eventType: 'http-request',
      request: { path: '/users' },
      issues: [],
      externalCalls: [],
    });
  });

  it.each([true, false])(
    'keeps numbered, timestamped actions when a handler rejects (validation %s)',
    async (validateOutput) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-17T12:00:00.000Z'));
      const output = createOutput();
      const logpal = new LogPal({
        eventType: 'summary-log',
        format: 'action-v1',
        validateOutput,
        logInitialization: false,
        logger: output,
      });
      const failure = new Error('handler failed');

      await expect(
        logpal.event({}, async () => {
          logpal.addAction({
            name: 'Account loaded',
            custom: { id: 'acct-1' },
          });
          await Promise.resolve();
          vi.setSystemTime(new Date('2026-11-17T12:00:01.000Z'));
          logpal.addAction({ name: 'Account updated' });
          throw failure;
        }),
      ).rejects.toBe(failure);

      expect(output.error).toHaveBeenCalledTimes(1);
      expect(readLog(output, 'error')).toMatchObject({
        actions: [
          {
            name: 'Account loaded',
            custom: { id: 'acct-1' },
            number: 1,
            timestamp: '2026-11-17T12:00:00.000Z',
          },
          {
            name: 'Account updated',
            number: 2,
            timestamp: '2026-11-17T12:00:01.000Z',
          },
        ],
        issues: [
          {
            type: 'fatal',
            issue: { code: 'unhandled-error', message: 'handler failed' },
          },
        ],
      });
    },
  );

  it('isolates actions and their numbering between concurrent events', async () => {
    const output = createOutput();
    const logpal = new LogPal({
      eventType: 'summary-log',
      format: 'action-v1',
      validateOutput: true,
      logInitialization: false,
      logger: output,
    });
    const helper = (name: string) => logpal.addAction({ name });

    await Promise.all(
      ['first', 'second'].map((requestId) =>
        logpal.event({ requestId }, async () => {
          helper(`${requestId} started`);
          await Promise.resolve();
          helper(`${requestId} finished`);
        }),
      ),
    );

    expect(output.info).toHaveBeenCalledTimes(2);
    for (const [index, requestId] of ['first', 'second'].entries()) {
      expect(readLog(output, 'info', index)).toMatchObject({
        requestId,
        actions: [
          { name: `${requestId} started`, number: 1 },
          { name: `${requestId} finished`, number: 2 },
        ],
      });
    }
  });

  it('rejects actions outside an event and after finalization', () => {
    const output = createOutput();
    const logpal = new LogPal({
      eventType: 'summary-log',
      format: 'action-v1',
      validateOutput: true,
      logInitialization: false,
      logger: output,
    });

    expect(() => logpal.addAction({ name: 'Outside' })).toThrow(
      'No active LogPal event in this context',
    );
    expect(() =>
      logpal.event({}, () => {
        logpal.finalize();
        logpal.addAction({ name: 'Too late' });
      }),
    ).toThrow('Cannot modify a finalized LogPal event');
    expect(readLog(output, 'info')).not.toHaveProperty('actions');
    expect(readLog(output, 'error')).toMatchObject({
      eventType: 'logpal-call-after-finalization',
      logpal: { call: 'addAction', data: { name: 'Too late' } },
    });
  });

  it.each(['fatal', 'error', 'warning'] as const)(
    'uses the %s issue type for severity and sampling',
    async (type) => {
      const output = createOutput();
      const logpal = new LogPal({
        eventType: 'issues',
        format: 'action-v1',
        validateOutput: true,
        logInitialization: false,
        sampling: { error: 0, warn: 0, info: 0 },
        logger: output,
      });
      await logpal.event({}, () => {
        logpal.addIssue({
          type,
          issue: { code: 'example', message: 'Something happened' },
        });
        logpal.addIssue({ type: 'warning', issue: 'Later warning' });
      });

      expect(output.info).not.toHaveBeenCalled();
      expect(output.warn).not.toHaveBeenCalled();
      if (type === 'warning') {
        expect(output.error).not.toHaveBeenCalled();
      } else {
        expect(readLog(output, 'error')).toEqual({
          eventType: 'issues',
          issues: [
            { type, issue: { code: 'example', message: 'Something happened' } },
            { type: 'warning', issue: 'Later warning' },
          ],
          externalCalls: [],
        });
      }
    },
  );

  it('rejects invalid issue types from JavaScript callers', async () => {
    const output = createOutput();
    const logpal = new LogPal({
      eventType: 'issues',
      format: 'action-v1',
      validateOutput: false,
      logInitialization: false,
      logger: output,
    });
    await logpal.event({}, () => {
      expect(() => Reflect.apply(logpal.addIssue, logpal, [{}])).toThrow(
        'Issue type must be fatal, error, or warning',
      );
    });
    expect(readLog(output, 'info').issues).toEqual([]);
  });

  it.each([
    { issue: 'Slow response' },
    { issue: { code: 'failed', details: { retries: 3 } } },
    { issue: ['first', { reason: 'failed' }] },
    { issue: 42 },
    { issue: false },
    { issue: null },
  ])('preserves arbitrary issue data: $issue', ({ issue }) => {
    const output = createOutput();
    const logpal = new LogPal({
      eventType: 'issues',
      format: 'action-v1',
      validateOutput: true,
      logInitialization: false,
      logger: output,
    });
    logpal.event({}, () => {
      logpal.addIssue({ type: 'error', issue });
    });
    expect(readLog(output, 'error').issues).toEqual([{ type: 'error', issue }]);
  });

  it('requires issue data and emits only type and issue fields', () => {
    const output = createOutput();
    const logpal = new LogPal({
      eventType: 'issues',
      format: 'action-v1',
      validateOutput: false,
      logInitialization: false,
      logger: output,
    });
    logpal.event({}, () => {
      expect(() =>
        Reflect.apply(logpal.addIssue, logpal, [{ type: 'error' }]),
      ).toThrow('Issue data must include issue');
      Reflect.apply(logpal.addIssue, logpal, [
        { type: 'warning', issue: 'Example', extra: 'ignored' },
      ]);
      if (false) {
        // @ts-expect-error An issue payload is required.
        logpal.addIssue({ type: 'error' });
        // @ts-expect-error Payload fields belong inside issue.
        logpal.addIssue({ type: 'error', issue: 'Example', code: 'example' });
      }
    });
    expect(readLog(output, 'warn').issues).toEqual([
      { type: 'warning', issue: 'Example' },
    ]);
  });

  it.each([true, false])(
    'logs Lambda data before timeout exactly once (validation %s)',
    async (validateOutput) => {
      vi.useFakeTimers();
      const output = createOutput();
      const format = z.object({ required: z.string() });
      const parse = vi.spyOn(format, 'safeParse');
      const logpal = new LogPal({
        eventType: 'lambda',
        format,
        validateOutput,
        logInitialization: false,
        sampling: { error: 0, info: 0 },
        logger: output,
      });
      const context = createLambdaContext({
        awsRequestId: 'invocation-1',
        getRemainingTimeInMillis: vi.fn(function (this: unknown) {
          expect(this).toBe(context);
          return 1000;
        }),
      });
      let finish: (value: number) => void = () => undefined;
      const pending = new Promise<number>((resolve) => {
        finish = resolve;
      });
      const result = logpal.event({ lambdaContext: context }, () => {
        logpal.addAction({ name: 'Started' });
        logpal.initExternalCall({ url: 'https://example.com', method: 'GET' });
        return pending;
      });

      await vi.advanceTimersByTimeAsync(899);
      expect(output.error).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(readLog(output, 'error')).toMatchObject({
        requestId: 'invocation-1',
        issues: [{ type: 'fatal', issue: { code: 'lambda-timeout' } }],
        actions: [{ name: 'Started', number: 1 }],
        externalCalls: [{ status: 'started' }],
      });
      if (validateOutput) {
        expect(readLog(output, 'error')._logpal).toEqual({
          issues: [
            {
              type: 'error',
              issue: { path: 'required', code: 'invalid_type' },
            },
          ],
        });
      } else {
        expect(readLog(output, 'error')).not.toHaveProperty('_logpal');
      }
      finish(42);
      await expect(result).resolves.toBe(42);
      await vi.advanceTimersByTimeAsync(1000);
      expect(output.error).toHaveBeenCalledTimes(1);
      expect(context.getRemainingTimeInMillis).toHaveBeenCalledTimes(1);
      expect(parse).toHaveBeenCalledTimes(validateOutput ? 1 : 0);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(['success', 'failure', 'manual', 'sampled-out'])(
    'cancels the Lambda timer on %s and leaves the next invocation clean',
    async (outcome) => {
      vi.useFakeTimers();
      const output = createOutput();
      const logpal = new LogPal({
        eventType: 'lambda',
        format: 'action-v1',
        validateOutput: true,
        logInitialization: false,
        sampling: { info: outcome === 'sampled-out' ? 0 : 1 },
        logger: output,
      });
      const context = createLambdaContext();
      const failure = new Error('Failed');
      const result = logpal.event({ lambdaContext: context }, async () => {
        if (outcome === 'manual') logpal.finalize();
        await Promise.resolve();
        if (outcome === 'failure') throw failure;
        return 42;
      });
      if (outcome === 'failure') await expect(result).rejects.toBe(failure);
      else await expect(result).resolves.toBe(42);

      expect(vi.getTimerCount()).toBe(0);
      await logpal.event(
        { requestId: 'next', lambdaContext: context },
        () => 7,
      );
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(2000);
      expect(output.error).toHaveBeenCalledTimes(outcome === 'failure' ? 1 : 0);
      expect(output.info).toHaveBeenCalledTimes(
        outcome === 'sampled-out' ? 0 : outcome === 'failure' ? 1 : 2,
      );
    },
  );

  it('isolates Lambda deadlines and honors explicit request IDs', async () => {
    vi.useFakeTimers();
    const output = createOutput();
    const logpal = new LogPal({
      eventType: 'lambda',
      format: 'action-v1',
      validateOutput: false,
      lambdaTimeoutBufferMs: 200,
      logInitialization: false,
      logger: output,
    });
    const results = [1000, 2000].map((remainingMs) =>
      logpal.event(
        {
          requestId: `explicit-${remainingMs}`,
          lambdaContext: createLambdaContext({
            awsRequestId: 'fallback',
            getRemainingTimeInMillis: () => remainingMs,
          }),
        },
        async () => {
          logpal.addData({ context: { remainingMs } });
          await new Promise((resolve) => setTimeout(resolve, remainingMs));
        },
      ),
    );
    await vi.advanceTimersByTimeAsync(800);
    expect(output.error).toHaveBeenCalledTimes(1);
    expect(readLog(output, 'error')).toMatchObject({
      requestId: 'explicit-1000',
      context: { remainingMs: 1000 },
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(output.error).toHaveBeenCalledTimes(2);
    expect(readLog(output, 'error', 1)).toMatchObject({
      requestId: 'explicit-2000',
      context: { remainingMs: 2000 },
    });
    await vi.advanceTimersByTimeAsync(200);
    await Promise.all(results);
    expect(output.error).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('adds no timers without Lambda context and preserves synchronous returns', () => {
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const output = createOutput();
    const logpal = new LogPal({
      eventType: 'regular',
      format: 'action-v1',
      validateOutput: false,
      logInitialization: false,
      logger: output,
    });
    expect(logpal.event({}, () => 42)).toBe(42);
    expect(output.info).toHaveBeenCalledTimes(1);
    expect(timer).not.toHaveBeenCalled();
  });

  it.each([0, -1, NaN, Infinity])(
    'rejects invalid Lambda buffer %s',
    (buffer) => {
      expect(
        () =>
          new LogPal({
            eventType: 'lambda',
            format: 'action-v1',
            validateOutput: false,
            lambdaTimeoutBufferMs: buffer,
            logInitialization: false,
          }),
      ).toThrow('lambdaTimeoutBufferMs must be a positive finite number');
    },
  );

  it('clears the Lambda timer when a synchronous handler throws', () => {
    vi.useFakeTimers();
    const output = createOutput();
    const logpal = new LogPal({
      eventType: 'lambda',
      format: 'action-v1',
      validateOutput: false,
      logInitialization: false,
      logger: output,
    });
    const failure = new Error('Failed synchronously');
    expect(() =>
      logpal.event(
        {
          lambdaContext: createLambdaContext(),
        },
        () => {
          throw failure;
        },
      ),
    ).toThrow(failure);
    expect(vi.getTimerCount()).toBe(0);
    expect(readLog(output, 'error').issues).toMatchObject([
      { type: 'fatal', issue: { code: 'unhandled-error' } },
    ]);
  });

  it('waits for thenables before finalizing', async () => {
    const output = createOutput();
    const logpal = new LogPal({
      eventType: 'thenable',
      format: 'action-v1',
      validateOutput: false,
      logInitialization: false,
      logger: output,
    });
    const thenable = {
      then: (resolve: (value: number) => void) => resolve(42),
    };
    const result = logpal.event({}, () => thenable);
    expect(output.info).not.toHaveBeenCalled();
    await expect(result).resolves.toBe(42);
    expect(output.info).toHaveBeenCalledTimes(1);
  });
});
