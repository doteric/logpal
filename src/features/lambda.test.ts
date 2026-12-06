import { afterEach, describe, expect, it, vi } from 'vitest';
import { scheduleLambdaTimeout } from './lambda.js';

describe('Lambda deadline timer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not keep the process alive', () => {
    const timer = scheduleLambdaTimeout(
      { getRemainingTimeInMillis: () => 1000 },
      100,
      vi.fn(),
    );
    try {
      expect(timer.hasRef()).toBe(false);
    } finally {
      clearTimeout(timer);
    }
  });

  it.each([50, 0, -1])(
    'schedules immediately when only %s ms remain',
    async (remainingMs) => {
      vi.useFakeTimers();
      const finalize = vi.fn();
      scheduleLambdaTimeout(
        { getRemainingTimeInMillis: () => remainingMs },
        100,
        finalize,
      );
      await vi.advanceTimersByTimeAsync(1);
      expect(finalize).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([NaN, Infinity, -Infinity])(
    'rejects invalid remaining time %s without creating a timer',
    (remainingMs) => {
      vi.useFakeTimers();
      expect(() =>
        scheduleLambdaTimeout(
          { getRemainingTimeInMillis: () => remainingMs },
          100,
          vi.fn(),
        ),
      ).toThrow('Lambda remaining time must be a finite number');
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
