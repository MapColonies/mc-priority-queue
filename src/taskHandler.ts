import { IHttpRetryConfig } from '@map-colonies/mc-utils';
import { Logger } from '@map-colonies/types';
import { NotFoundError } from '@map-colonies/error-types';
import { JobManagerClient } from './jobManagerClient';
import { HeartbeatClient } from './heartbeatClient';
import { ITaskResponse, IUpdateTaskBody, OperationStatus } from './models/dataTypes';
import { httpClientConfig } from './models/utils';
import { IJobStatusPollOptions, resolveJobStatusPollOptions, cancelledTaskStatus, TaskCancelReason } from './models/cancellation';
import { TaskCancellationWatcher } from './taskCancellationWatcher';

const minValidPercentage = 0;
const maxValidPercentage = 100;
export interface ITaskHandlerOptions {
  jobManagerBaseUrl: string;
  heartbeatUrl: string;
  dequeueIntervalMs: number;
  heartbeatIntervalMs: number;
  /** Default: the package's httpClientConfig. */
  httpRetryConfig?: IHttpRetryConfig;
  /** Default 'jobManagerClient'. */
  jobTargetService?: string;
  /** Default 'heartbeatClient'. */
  heartbeatTargetService?: string;
  /** Default true. */
  disableJobManagerDebugLogs?: boolean;
  /** Default true. */
  disableHeartbeatDebugLogs?: boolean;
  /** Default: disabled. */
  jobStatusPoll?: IJobStatusPollOptions;
}

export class TaskHandler {
  public jobManagerClient: JobManagerClient;
  public heartbeatClient: HeartbeatClient;
  protected readonly taskCancellationWatcher: TaskCancellationWatcher;
  protected jobManagerBaseUrl: string;
  protected heartbeatUrl: string;
  protected dequeueIntervalMs: number;

  public constructor(
    protected readonly logger: Logger,
    options: ITaskHandlerOptions
  ) {
    const {
      jobManagerBaseUrl,
      heartbeatUrl,
      dequeueIntervalMs,
      heartbeatIntervalMs,
      httpRetryConfig = httpClientConfig,
      jobTargetService = 'jobManagerClient',
      heartbeatTargetService = 'heartbeatClient',
      disableJobManagerDebugLogs = true,
      disableHeartbeatDebugLogs = true,
      jobStatusPoll = { enabled: false },
    } = options;
    this.jobManagerBaseUrl = jobManagerBaseUrl;
    this.heartbeatUrl = heartbeatUrl;
    this.dequeueIntervalMs = dequeueIntervalMs;
    this.jobManagerClient = new JobManagerClient(logger, jobManagerBaseUrl, httpRetryConfig, jobTargetService, disableJobManagerDebugLogs);
    this.taskCancellationWatcher = new TaskCancellationWatcher(logger, this.jobManagerClient, resolveJobStatusPollOptions(jobStatusPoll));
    this.heartbeatClient = new HeartbeatClient(
      logger,
      heartbeatIntervalMs,
      heartbeatUrl,
      httpRetryConfig,
      heartbeatTargetService,
      disableHeartbeatDebugLogs
    );
  }

  /**
   * The abort signal of a task taken by this handler, or undefined once its ack or reject has finished.
   * If ack fails after the signal fired, the signal is kept until reject is called.
   * Every task must end with ack or reject; if ack fails, call reject. Otherwise the task's poll or signal is never cleaned up.
   */
  public getSignal(taskId: string): AbortSignal | undefined {
    return this.taskCancellationWatcher.getSignal(taskId);
  }

  public async waitForTask<T>(jobType: string, taskType: string): Promise<ITaskResponse<T>> {
    let task: ITaskResponse<T> | null;
    this.logger.info({
      jobType,
      taskType,
      msg: `waitForTask jobType=${jobType}, taskType=${taskType}`,
    });
    do {
      task = await this.dequeue(jobType, taskType);
      await new Promise((resolve) => setTimeout(resolve, this.dequeueIntervalMs));
    } while (!task);
    return task;
  }

  public async dequeue<T>(jobType: string, taskType: string): Promise<ITaskResponse<T> | null> {
    try {
      const response = await this.jobManagerClient.consume<T>(jobType, taskType);
      if (response) {
        const taskId = response.id;
        this.heartbeatClient.start(taskId);
        this.taskCancellationWatcher.start(response.jobId, taskId);
      }
      return response;
    } catch (err) {
      if (err instanceof NotFoundError) {
        return null;
      } else {
        this.logger.error({
          err,
          jobType,
          taskType,
          msg: `dequeue FAILED for jobType=${jobType}, taskType=${taskType}`,
          errorMessage: (err as { message: string }).message,
        });
        throw err;
      }
    }
  }

  public async reject<T>(jobId: string, taskId: string, isRecoverable: boolean, reason?: string): Promise<void> {
    try {
      this.logger.info({
        jobId,
        taskId,
        isRecoverable,
        reason,
        msg: `reject task jobId=${jobId}, taskId=${taskId}`,
      });
      const cancelReason = this.taskCancellationWatcher.stop(taskId);
      await this.heartbeatClient.stop(taskId);
      if (cancelReason !== undefined) {
        await this.reportCancelled(jobId, taskId, cancelReason, reason);
        return;
      }
      let payload: IUpdateTaskBody<T> | undefined;
      if (isRecoverable) {
        const task = await this.jobManagerClient.getTask(jobId, taskId);
        payload = {
          status: OperationStatus.PENDING,
          attempts: task.attempts + 1,
          reason: reason,
        };
      } else {
        payload = {
          status: OperationStatus.FAILED,
          reason,
        };
      }
      this.logger.info({
        jobId,
        taskId,
        isRecoverable,
        reason,
        payload,
        msg: `reject task, update with payload, jobId=${jobId}, taskId=${taskId}`,
      });
      await this.jobManagerClient.updateTask(jobId, taskId, payload);
    } catch (err) {
      this.logger.error({
        err,
        jobId,
        taskId,
        isRecoverable,
        reason,
        msg: `reject task FAILED, jobId=${jobId}, taskId=${taskId}`,
        errorMessage: (err as { message: string }).message,
      });
      throw err;
    } finally {
      this.taskCancellationWatcher.release(taskId);
    }
  }

  public async ack<T>(jobId: string, taskId: string): Promise<void> {
    try {
      this.logger.info({
        jobId,
        taskId,
        msg: `ack task with jobId=${jobId}, taskId=${taskId}`,
      });
      const cancelReason = this.taskCancellationWatcher.stop(taskId);
      await this.heartbeatClient.stop(taskId);
      if (cancelReason === 'JobNotFound') {
        this.logger.warn({ jobId, taskId, msg: `job ${jobId} no longer exists; not acking task ${taskId}` });
        this.taskCancellationWatcher.release(taskId);
        return;
      }
      const payload: IUpdateTaskBody<T> = {
        status: OperationStatus.COMPLETED,
        percentage: maxValidPercentage,
      };
      await this.jobManagerClient.updateTask(jobId, taskId, payload);
      this.taskCancellationWatcher.release(taskId);
    } catch (err) {
      this.logger.error({
        err,
        jobId,
        taskId,
        msg: `ack task failed with jobId=${jobId}, taskId=${taskId}`,
        errorMessage: (err as { message: string }).message,
      });
      // A fired signal is kept for the worker's reject, which reports the task Aborted or Expired and then releases it.
      if (this.getSignal(taskId)?.aborted !== true) {
        this.taskCancellationWatcher.release(taskId);
      }
      throw err;
    }
  }

  public async updateProgress<T>(jobId: string, taskId: string, percentage: number): Promise<void> {
    const percentageValidValue = Math.min(Math.max(minValidPercentage, percentage), maxValidPercentage);
    try {
      this.logger.debug({
        jobId,
        taskId,
        percentageValidValue,
        msg: `updateProgress of task with jobId=${jobId}, taskId=${taskId}`,
      });
      const payload: IUpdateTaskBody<T> = {
        status: OperationStatus.IN_PROGRESS,
        percentage: percentageValidValue,
      };
      await this.jobManagerClient.updateTask(jobId, taskId, payload);
    } catch (err) {
      this.logger.info({
        err,
        jobId,
        taskId,
        percentageValidValue,
        msg: `updateProgress of task FAILED with jobId=${jobId}, taskId=${taskId}`,
        errorMessage: (err as { message: string }).message,
      });
      throw err;
    }
  }

  private async reportCancelled(jobId: string, taskId: string, cancelReason: TaskCancelReason, reason?: string): Promise<void> {
    const status = cancelledTaskStatus(cancelReason);
    if (status === null) {
      this.logger.warn({ jobId, taskId, msg: `job ${jobId} no longer exists; not reporting task ${taskId}` });
      return;
    }
    await this.jobManagerClient.updateTask(jobId, taskId, { status, reason });
  }
}
