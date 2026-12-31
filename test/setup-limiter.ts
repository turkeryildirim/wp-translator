/** No spacing and no waits between stubbed requests; the limiter's own tests set theirs. */
import { beforeEach } from 'vitest';
import { configureLimiter, resetLimiter } from '../src/wporg/limiter.ts';

const quiet = (): void => {
  resetLimiter();
  configureLimiter({ spacingMs: 0, cooldownMs: 0, retryDelaysMs: [0, 0, 0] });
};

quiet();
beforeEach(quiet);
