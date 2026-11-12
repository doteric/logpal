import LogPal from '../../src/index.js';

export const logpal = new LogPal({
  validateOutput: true,
  eventType: 'http-request',
  format: 'httpRequest-v1',
  sampling: {
    error: 1,
    warn: 1,
    info: 1,
  },
});
