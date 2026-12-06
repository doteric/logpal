import { resolveFormat } from '../formats/utils/index.js';
import { errorDetails, isRecord, mergeLogData } from './loggerUtils.js';
import { shouldSample } from './sampling.js';
import { scheduleLambdaTimeout } from './lambda.js';
import type { FormatOption, LogDataFor } from '../formats/utils/index.js';
import type {
  ActionData,
  ExternalCallData,
  IssueData,
  LogLevel,
  LogPalEventOptions,
  ProvidedInitExternalCallData,
} from './types.js';
import type { ZodType } from 'zod';

type EventLogger = Pick<Console, 'info' | 'warn' | 'error'>;
type SamplingRates = Record<LogLevel, number>;

/** State and finalization for one LogPal event. */
export class LogPalEvent<Format extends FormatOption> {
  private readonly format: ZodType;
  private readonly requestId: string | undefined;
  private finalized = false;
  private level: LogLevel = 'info';
  private data: Record<string, unknown> = {};
  private readonly issues: IssueData[] = [];
  private timeout?: ReturnType<typeof setTimeout>;
  private readonly externalCalls: ExternalCallData[] = [];
  private readonly actions: (ActionData & {
    number: number;
    timestamp: string;
  })[] = [];

  public constructor(
    private readonly eventType: string,
    format: Format,
    private readonly options: LogPalEventOptions,
    private readonly sampling: SamplingRates,
    private readonly output: EventLogger,
    private readonly validateOutput: boolean,
    private readonly lambdaTimeoutBufferMs: number,
  ) {
    this.format = resolveFormat(format);
    this.requestId = options.requestId ?? options.lambdaContext?.awsRequestId;
  }

  public addData(data: LogDataFor<Format>) {
    this.assertOpen('addData', data);
    if (!isRecord(data)) throw new TypeError('addData expects an object');
    this.data = mergeLogData(this.data, data);
  }

  public addIssue(data: IssueData) {
    this.assertOpen('addIssue', data);
    if (
      !isRecord(data) ||
      (data.type !== 'fatal' &&
        data.type !== 'error' &&
        data.type !== 'warning')
    ) {
      throw new TypeError('Issue type must be fatal, error, or warning');
    }
    if (!('issue' in data))
      throw new TypeError('Issue data must include issue');
    if (data.type !== 'warning') this.level = 'error';
    else if (this.level !== 'error') this.level = 'warn';
    this.issues.push({ type: data.type, issue: data.issue });
  }

  public addAction(data: ActionData) {
    this.assertOpen('addAction', data);
    this.actions.push({
      ...data,
      number: this.actions.length + 1,
      timestamp: new Date().toISOString(),
    });
  }

  public initExternalCall(data: ProvidedInitExternalCallData) {
    this.assertOpen('initExternalCall', data);

    const startedAt = Date.now();

    const call: ExternalCallData = { ...data, status: 'started' };
    this.externalCalls.push(call);

    let finished = false;

    return {
      finish: (data: {
        statusCode: number;
        custom?: Record<string, unknown>;
      }) => {
        this.assertOpen('externalCall.finish', { externalCall: call, data });
        if (finished)
          throw new Error('External call has already been finished');
        Object.assign(call, data);
        call.status = 'finished';
        call.durationMs = Date.now() - startedAt;
        finished = true;
      },
    };
  }

  public handle<T>(handler: () => T): T | Promise<T> {
    if (this.options.lambdaContext) {
      this.timeout = scheduleLambdaTimeout(
        this.options.lambdaContext,
        this.lambdaTimeoutBufferMs,
        () => {
          this.addIssue({
            type: 'fatal',
            issue: {
              code: 'lambda-timeout',
              message:
                'Lambda deadline approaching; event finalized before timeout',
            },
          });
          this.finalize();
        },
      );
    }
    try {
      const result = handler();
      if (
        result !== null &&
        (typeof result === 'object' || typeof result === 'function') &&
        'then' in result &&
        typeof result.then === 'function'
      ) {
        return Promise.resolve(result)
          .catch((error: unknown) => {
            this.recordUnhandledError(error);
            throw error;
          })
          .finally(() => this.finalize());
      }
      this.finalize();
      return result;
    } catch (error) {
      this.recordUnhandledError(error);
      this.finalize();
      throw error;
    }
  }

  public finalize() {
    if (this.finalized) return;
    this.finalized = true;
    if (this.timeout) {
      clearTimeout(this.timeout);
      this.timeout = undefined;
    }

    // TODO: Consider automatically adding response.durationMs for HTTP request events before validation.
    const validation = this.validateOutput
      ? this.format.safeParse(this.data)
      : undefined;
    const validatedData =
      validation?.success && isRecord(validation.data)
        ? validation.data
        : this.data;
    const log: Record<string, unknown> = {
      ...validatedData,
      eventType: this.eventType,
      requestId: this.requestId,
      issues: this.issues,
      externalCalls: this.externalCalls,
      ...(this.actions.length > 0 ? { actions: this.actions } : {}),
    };
    if (
      !shouldSample(
        this.level,
        this.sampling,
        this.options.shouldBypassSampling,
        this.requestId,
      )
    ) {
      return;
    }

    if (validation && !validation.success) {
      log._logpal = {
        issues: validation.error.issues.map((issue) => ({
          type: 'error',
          issue: {
            path:
              issue.code === 'unrecognized_keys'
                ? issue.keys.join('.')
                : issue.path.join('.'),
            code: issue.code,
          },
        })),
      };
      this.output[this.level](JSON.stringify(log));
      return;
    }
    this.output[this.level](JSON.stringify(log));
  }

  private recordUnhandledError(error: unknown) {
    if (this.finalized) return;
    this.level = 'error';
    this.issues.push({
      type: 'fatal',
      issue: {
        code: 'unhandled-error',
        message: error instanceof Error ? error.message : 'Unhandled error',
        details: errorDetails(error),
      },
    });
  }

  private assertOpen(call: string, data: unknown) {
    if (!this.finalized) return;

    this.output.error(
      JSON.stringify({
        eventType: 'logpal-call-after-finalization',
        id: this.requestId,
        logpal: {
          eventType: this.eventType,
          call,
          data,
        },
      }),
    );
    throw new Error('Cannot modify a finalized LogPal event');
  }
}
