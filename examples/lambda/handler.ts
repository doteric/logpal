import { logpal } from './logpal.js';
import { handleRequest } from './operations.js';
import type { LambdaContext } from '../../src/index.js';

const shouldBypassSampling = (event: unknown) =>
  event !== null &&
  typeof event === 'object' &&
  'path' in event &&
  typeof event.path === 'string' &&
  event.path.startsWith('/example');

export const handler = (event: unknown, context: LambdaContext) => {
  return logpal.event(
    {
      lambdaContext: context,
      shouldBypassSampling: () => shouldBypassSampling(event),
    },
    async () => {
      handleRequest();
    },
  );
};
