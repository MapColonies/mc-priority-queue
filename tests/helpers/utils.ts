import { Logger } from '@map-colonies/types';

const DEFAULT_WAIT_TIMEOUT_MS = 1000;
const WAIT_STEP_MS = 10;

const noop = (): void => undefined;
const silentLogger: Logger = { debug: noop, info: noop, warn: noop, error: noop, fatal: noop };

/** Resolves once condition() is true; rejects after timeoutMs. */
async function waitFor(condition: () => boolean, timeoutMs = DEFAULT_WAIT_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
  }
}

export { silentLogger, waitFor };
