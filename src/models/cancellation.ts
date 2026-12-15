import { OperationStatus } from './dataTypes';

const DEFAULT_INTERVAL_MS = 10000;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_JITTER_RATIO = 0.2;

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

interface IJobStatusPollOptions {
  enabled: boolean;
  intervalMs?: number;
  timeoutMs?: number;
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
