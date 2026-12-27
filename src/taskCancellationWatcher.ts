import { NotFoundError } from '@map-colonies/error-types';
import { Logger } from '@map-colonies/types';
import { JobManagerClient } from './jobManagerClient';
import { ResolvedJobStatusPollOptions, TaskCancelledError, TaskCancelReason } from './models/cancellation';
import { OperationStatus } from './models/dataTypes';

const signedRangeWidth = 2;

function randomSigned(): number {
  return signedRangeWidth * Math.random() - 1;
}

interface TaskCancellationState {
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
class TaskCancellationWatcher {
  private readonly states = new Map<string, TaskCancellationState>();

  public constructor(
    private readonly logger: Logger,
    private readonly jobManagerClient: JobManagerClient,
    private readonly options: ResolvedJobStatusPollOptions
  ) {}

  public start(jobId: string, taskId: string): void {
    if (this.states.has(taskId)) {
      this.logger.warn({ jobId, taskId, msg: `task ${taskId} is already tracked; stopping its previous poll` });
      this.stop(taskId);
    }
    const state: TaskCancellationState = { jobId, controller: new AbortController(), stopped: false };
    this.states.set(taskId, state);
    if (this.options.enabled) {
      const { intervalMs } = this.options;
      this.logger.info({ jobId, taskId, intervalMs, msg: `starting job-status poll for jobId=${jobId}, taskId=${taskId}` });
      this.schedulePoll(taskId, state);
    }
  }

  /**
   * Stops the task's poll but keeps its signal until release(), so a retry after a failed final update still sees it.
   * Returns why the signal fired, or undefined if it never did.
   */
  public stop(taskId: string): TaskCancelReason | undefined {
    const state = this.states.get(taskId);
    if (!state) {
      return undefined;
    }
    state.stopped = true;
    clearTimeout(state.timer);
    const { signal } = state.controller;
    const cancelReason = signal.aborted ? (signal.reason as TaskCancelledError).reason : undefined;
    this.logger.debug({ jobId: state.jobId, taskId, cancelReason, msg: `stopped watching taskId=${taskId} for cancellation` });
    return cancelReason;
  }

  /** Forgets the task, once its final update went through or nothing needs sending. */
  public release(taskId: string): void {
    const state = this.states.get(taskId);
    if (!state) {
      return;
    }
    this.states.delete(taskId);
    this.logger.debug({ jobId: state.jobId, taskId, msg: `released the cancellation state of taskId=${taskId}` });
  }

  public getSignal(taskId: string): AbortSignal | undefined {
    return this.states.get(taskId)?.controller.signal;
  }

  private schedulePoll(taskId: string, state: TaskCancellationState): void {
    const { intervalMs, jitterRatio } = this.options;
    const delayMs = intervalMs * (1 + jitterRatio * randomSigned());
    state.timer = setTimeout(() => void this.pollJobStatus(taskId, state), delayMs).unref();
  }

  private async pollJobStatus(taskId: string, state: TaskCancellationState): Promise<void> {
    state.timer = undefined;
    try {
      const status = await withTimeout(this.jobManagerClient.getJobStatus(state.jobId), this.options.timeoutMs);
      if (status === OperationStatus.ABORTED) {
        this.fireCancellation(taskId, state, 'JobAborted');
      } else if (status === OperationStatus.EXPIRED) {
        this.fireCancellation(taskId, state, 'JobExpired');
      }
    } catch (err) {
      if (err instanceof NotFoundError) {
        this.fireCancellation(taskId, state, 'JobNotFound');
      } else {
        this.logger.warn({
          err,
          jobId: state.jobId,
          taskId,
          msg: `job-status poll failed for jobId=${state.jobId}, taskId=${taskId}; will retry next interval`,
          errorMessage: (err as { message: string }).message,
        });
      }
    } finally {
      if (!state.stopped && !state.controller.signal.aborted) {
        this.schedulePoll(taskId, state);
      }
    }
  }

  private fireCancellation(taskId: string, state: TaskCancellationState, reason: TaskCancelReason): void {
    if (state.stopped) {
      return;
    }
    this.logger.warn({ jobId: state.jobId, taskId, reason, msg: `cancelling task taskId=${taskId}: job ${state.jobId} ${reason}` });
    state.controller.abort(new TaskCancelledError(reason, state.jobId, taskId));
  }
}

export { TaskCancellationWatcher };
