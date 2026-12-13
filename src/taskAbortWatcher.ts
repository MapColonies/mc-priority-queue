import { NotFoundError } from '@map-colonies/error-types';
import { Logger } from '@map-colonies/types';
import { JobManagerClient } from './jobManagerClient';
import { ResolvedAbortPollOptions, TaskAbortedError, TaskAbortReason } from './models/abort';
import { OperationStatus } from './models/dataTypes';

const signedRangeWidth = 2;

function randomSigned(): number {
  return signedRangeWidth * Math.random() - 1;
}

interface TaskAbortState {
  jobId: string;
  controller: AbortController;
  timer?: NodeJS.Timeout;
  stopped: boolean;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs}ms`)), timeoutMs).unref();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Keeps an abort signal per running task and, when the poll is enabled, fires it when the task's job is
 * Aborted, Expired or gone (404).
 */
class TaskAbortWatcher {
  private readonly states = new Map<string, TaskAbortState>();

  public constructor(
    private readonly logger: Logger,
    private readonly jobManagerClient: JobManagerClient,
    private readonly options: ResolvedAbortPollOptions
  ) {}

  public start(jobId: string, taskId: string): void {
    const state: TaskAbortState = { jobId, controller: new AbortController(), stopped: false };
    this.states.set(taskId, state);
    if (this.options.enabled) {
      this.schedulePoll(taskId, state);
    }
  }

  /** Stops the task's poll and forgets the task. The signal is not aborted. Returns what was kept for the task, if anything. */
  public stop(taskId: string): TaskAbortState | undefined {
    const state = this.states.get(taskId);
    if (state) {
      state.stopped = true;
      clearTimeout(state.timer);
      this.states.delete(taskId);
    }
    return state;
  }

  public getSignal(taskId: string): AbortSignal | undefined {
    return this.states.get(taskId)?.controller.signal;
  }

  private schedulePoll(taskId: string, state: TaskAbortState): void {
    const { intervalMs, jitterRatio } = this.options;
    const delayMs = intervalMs * (1 + jitterRatio * randomSigned());
    state.timer = setTimeout(() => void this.pollJobStatus(taskId, state), delayMs).unref();
  }

  private async pollJobStatus(taskId: string, state: TaskAbortState): Promise<void> {
    state.timer = undefined;
    try {
      const status = await withTimeout(this.jobManagerClient.getJobStatus(state.jobId), this.options.timeoutMs);
      if (status === OperationStatus.ABORTED) {
        this.fireAbort(taskId, state, 'JobAborted');
      } else if (status === OperationStatus.EXPIRED) {
        this.fireAbort(taskId, state, 'JobExpired');
      }
    } catch (err) {
      if (err instanceof NotFoundError) {
        this.fireAbort(taskId, state, 'JobNotFound');
      } else {
        this.logger.warn({
          err,
          jobId: state.jobId,
          taskId,
          msg: `abort poll failed for jobId=${state.jobId}, taskId=${taskId}; will retry next interval`,
          errorMessage: (err as { message: string }).message,
        });
      }
    } finally {
      if (!state.stopped && !state.controller.signal.aborted) {
        this.schedulePoll(taskId, state);
      }
    }
  }

  private fireAbort(taskId: string, state: TaskAbortState, reason: TaskAbortReason): void {
    if (state.stopped) {
      return;
    }
    this.logger.warn({ jobId: state.jobId, taskId, reason, msg: `aborting task taskId=${taskId}: job ${state.jobId} ${reason}` });
    state.controller.abort(new TaskAbortedError(reason, state.jobId, taskId));
  }
}

export { TaskAbortWatcher, TaskAbortState };
