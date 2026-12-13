const DEFAULT_INTERVAL_MS = 10000;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_JITTER_RATIO = 0.2;

type TaskAbortReason = 'JobAborted' | 'JobExpired' | 'JobNotFound';

/** The reason of a task's abort signal: `signal.throwIfAborted()` throws it. */
class TaskAbortedError extends Error {
  public readonly name = 'TaskAbortedError';

  public constructor(
    public readonly reason: TaskAbortReason,
    public readonly jobId: string,
    public readonly taskId: string
  ) {
    super(`task ${taskId} stopped: job ${jobId} ${reason}`);
  }
}

/** Opt-in job-status poll that fires each running task's abort signal. */
interface IAbortPollOptions {
  enabled: boolean;
  /** Time between polls. Default 10000. */
  intervalMs?: number;
  /** How long one poll may take before it counts as failed. Default 5000, or intervalMs if shorter; at most intervalMs. */
  timeoutMs?: number;
  /** Random spread on each interval, as a fraction of intervalMs (0 to <1). Default 0.2. */
  jitterRatio?: number;
}

type ResolvedAbortPollOptions = Required<IAbortPollOptions>;

/** Fills in the defaults and, when the poll is enabled, rejects values that can't work. */
function resolveAbortPollOptions(options: IAbortPollOptions): ResolvedAbortPollOptions {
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
    throw new Error(`abortPoll.intervalMs must be greater than 0, got ${resolved.intervalMs}`);
  }
  if (!(resolved.timeoutMs > 0 && resolved.timeoutMs <= resolved.intervalMs)) {
    throw new Error(`abortPoll.timeoutMs must be greater than 0 and at most intervalMs (${resolved.intervalMs}), got ${resolved.timeoutMs}`);
  }
  if (!(resolved.jitterRatio >= 0 && resolved.jitterRatio < 1)) {
    throw new Error(`abortPoll.jitterRatio must be at least 0 and less than 1, got ${resolved.jitterRatio}`);
  }
  return resolved;
}

export { TaskAbortReason, TaskAbortedError, IAbortPollOptions, ResolvedAbortPollOptions, resolveAbortPollOptions };
