import { OperationStatus } from './dataTypes';

const DEFAULT_INTERVAL_MS = 10000;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_JITTER_RATIO = 0.2;
// The longest delay Node's setTimeout supports; anything longer (or non-finite) fires after 1 ms.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

type TaskCancelReason = 'JobAborted' | 'JobExpired' | 'JobNotFound';

/**
 * The status reported for a task cancelled because of its job; null means report nothing (the job is gone).
 * job-manager's expiry already marks running tasks Expired, while abort leaves them In-Progress.
 */
function cancelledTaskStatus(reason: TaskCancelReason): OperationStatus.ABORTED | OperationStatus.EXPIRED | null {
  switch (reason) {
    case 'JobAborted':
      return OperationStatus.ABORTED;
    case 'JobExpired':
      return OperationStatus.EXPIRED;
    case 'JobNotFound':
      return null;
  }
}

/** The reason of a task's abort signal: `signal.throwIfAborted()` throws it. */
class TaskCancelledError extends Error {
  public readonly name = 'TaskCancelledError';

  public constructor(
    public readonly reason: TaskCancelReason,
    public readonly jobId: string,
    public readonly taskId: string
  ) {
    super(`task ${taskId} cancelled: job ${jobId} ${reason}`);
  }
}

/** Opt-in job-status poll that fires each running task's abort signal. */
interface IJobStatusPollOptions {
  enabled: boolean;
  /** Time between polls. Default 10000. */
  intervalMs?: number;
  /** How long one poll may take before it counts as failed. Default 5000, or intervalMs if shorter; at most intervalMs. */
  timeoutMs?: number;
  /** Random spread on each interval, as a fraction of intervalMs (0 to <1). Default 0.2. */
  jitterRatio?: number;
}

type ResolvedJobStatusPollOptions = Required<IJobStatusPollOptions>;

function resolveJobStatusPollOptions(options: IJobStatusPollOptions): ResolvedJobStatusPollOptions {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const resolved = {
    enabled: options.enabled,
    intervalMs,
    timeoutMs: options.timeoutMs ?? Math.min(DEFAULT_TIMEOUT_MS, intervalMs),
    jitterRatio: options.jitterRatio ?? DEFAULT_JITTER_RATIO,
  };
  if (!resolved.enabled) {
    return resolved;
  }
  if (!(resolved.intervalMs > 0)) {
    throw new Error(`jobStatusPoll.intervalMs must be greater than 0, got ${resolved.intervalMs}`);
  }
  if (!(resolved.timeoutMs > 0 && resolved.timeoutMs <= resolved.intervalMs)) {
    throw new Error(`jobStatusPoll.timeoutMs must be greater than 0 and at most intervalMs (${resolved.intervalMs}), got ${resolved.timeoutMs}`);
  }
  if (!(resolved.jitterRatio >= 0 && resolved.jitterRatio < 1)) {
    throw new Error(`jobStatusPoll.jitterRatio must be at least 0 and less than 1, got ${resolved.jitterRatio}`);
  }
  const longestDelayMs = resolved.intervalMs * (1 + resolved.jitterRatio);
  if (!Number.isFinite(resolved.intervalMs) || longestDelayMs > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `jobStatusPoll.intervalMs must be a finite number of at most ${MAX_TIMER_DELAY_MS} ms including jitter, got ${resolved.intervalMs} (up to ${longestDelayMs} ms with jitterRatio ${resolved.jitterRatio})`
    );
  }
  return resolved;
}

export {
  TaskCancelReason,
  TaskCancelledError,
  IJobStatusPollOptions,
  ResolvedJobStatusPollOptions,
  resolveJobStatusPollOptions,
  cancelledTaskStatus,
};
