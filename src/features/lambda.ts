import type { Context } from 'aws-lambda';

/** The invocation context identifies Lambda and supplies its actual deadline. */
export const scheduleLambdaTimeout = (
  context: Pick<Context, 'getRemainingTimeInMillis'>,
  bufferMs: number,
  finalize: () => void,
) => {
  const remainingMs = context.getRemainingTimeInMillis();
  if (!Number.isFinite(remainingMs)) {
    throw new TypeError('Lambda remaining time must be a finite number');
  }

  // One unreferenced timer; no polling and no work on each logging call.
  const timer = setTimeout(finalize, Math.max(0, remainingMs - bufferMs));
  timer.unref();
  return timer;
};
