import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { StatusCodes } from 'http-status-codes';
import nock from 'nock';
import { IJobStatusPollOptions, TaskCancelledError } from '../../src/models/cancellation';
import { ITaskResponse, OperationStatus } from '../../src/models/dataTypes';
import { TaskHandler } from '../../src/taskHandler';
import { createJob } from '../helpers/mockData';
import { waitFor } from '../helpers/utils';
import { JOB_MANAGER_URL, createHandler, finishTask, setupNock, startTask } from '../helpers/taskHandlerHarness';

const POLL_INTERVAL_MS = 50;
const pollOptions: IJobStatusPollOptions = { enabled: true, intervalMs: POLL_INTERVAL_MS, timeoutMs: 25, jitterRatio: 0 };
// Long enough for 3 polls: used to show that something does NOT happen.
const QUIET_PERIOD_MS = POLL_INTERVAL_MS * 3;

describe('TaskHandler cancellation signal', function () {
  setupNock();

  function jobStatusRequest(task: ITaskResponse<unknown>): nock.Interceptor {
    return nock(JOB_MANAGER_URL).get(`/jobs/${task.jobId}`).query({ shouldReturnTasks: 'false' });
  }

  /** Records the body of every update sent for the task. */
  function captureTaskUpdates(task: ITaskResponse<unknown>): unknown[] {
    const bodies: unknown[] = [];
    nock(JOB_MANAGER_URL)
      .put(`/jobs/${task.jobId}/tasks/${task.id}`, (body: unknown) => {
        bodies.push(body);
        return true;
      })
      .reply(StatusCodes.OK, {})
      .persist();
    return bodies;
  }

  /** Answers the task's updates with 503 while job-manager is down, and records the bodies it accepts afterwards. */
  function flakyTaskUpdates(task: ITaskResponse<unknown>): { accepted: unknown[]; recover: () => void } {
    const accepted: unknown[] = [];
    let isDown = true;
    nock(JOB_MANAGER_URL)
      .put(`/jobs/${task.jobId}/tasks/${task.id}`)
      .reply((_uri, body) => {
        if (isDown) {
          return [StatusCodes.SERVICE_UNAVAILABLE, { message: 'job-manager is down' }];
        }
        accepted.push(body);
        return [StatusCodes.OK, {}];
      })
      .persist();
    return {
      accepted,
      recover: (): void => {
        isDown = false;
      },
    };
  }

  describe('Happy Path', function () {
    it('accepts a short interval when no timeout is given', function () {
      expect(() => createHandler({ enabled: true, intervalMs: 3000 })).not.toThrow();
    });

    it('does not check the other values while the poll is off', function () {
      expect(() => createHandler({ enabled: false, intervalMs: 0, jitterRatio: 1 })).not.toThrow();
    });

    it('does not poll job status and never fires while the poll is off', async function () {
      const handler = createHandler({ enabled: false });
      const task = await startTask(handler);
      const poll = jobStatusRequest(task)
        .reply(StatusCodes.OK, createJob({ id: task.jobId, status: OperationStatus.ABORTED }))
        .persist();

      const signal = handler.getSignal(task.id);
      await sleep(QUIET_PERIOD_MS);

      expect(signal?.aborted).toBe(false);
      expect(poll.isDone()).toBe(false);
      await finishTask(handler, task);
    });

    it.each([
      [OperationStatus.ABORTED, 'JobAborted'],
      [OperationStatus.EXPIRED, 'JobExpired'],
    ])('fires when the job is %s, with reason %s', async function (status, reason) {
      const handler = createHandler(pollOptions);
      const task = await startTask(handler);
      jobStatusRequest(task).reply(StatusCodes.OK, createJob({ id: task.jobId, status }));

      const signal = handler.getSignal(task.id);
      await waitFor(() => signal?.aborted === true);

      expect(signal?.reason).toBeInstanceOf(TaskCancelledError);
      expect(signal?.reason).toMatchObject({ reason, jobId: task.jobId, taskId: task.id });
      expect(() => signal?.throwIfAborted()).toThrow(TaskCancelledError);
      await finishTask(handler, task);
    });

    it('fires with reason JobNotFound when the job is gone', async function () {
      const handler = createHandler(pollOptions);
      const task = await startTask(handler);
      jobStatusRequest(task).reply(StatusCodes.NOT_FOUND, { message: 'Job not found' });

      const signal = handler.getSignal(task.id);
      await waitFor(() => signal?.aborted === true);

      expect(signal?.reason).toMatchObject({ reason: 'JobNotFound', jobId: task.jobId, taskId: task.id });
      await finishTask(handler, task);
    });

    it('stops polling and forgets the signal once the task is acked', async function () {
      const handler = createHandler(pollOptions);
      const task = await startTask(handler);
      let polls = 0;
      jobStatusRequest(task)
        .reply(() => {
          polls++;
          return [StatusCodes.OK, createJob({ id: task.jobId })];
        })
        .persist();
      await waitFor(() => polls >= 1);

      await finishTask(handler, task);
      const pollsAtAck = polls;
      await sleep(QUIET_PERIOD_MS);

      expect(handler.getSignal(task.id)).toBeUndefined();
      expect(polls).toBe(pollsAtAck);
    });
  });

  describe('Bad Path', function () {
    it.each([
      ['intervalMs is 0', { enabled: true, intervalMs: 0 }],
      ['timeoutMs is longer than intervalMs', { enabled: true, intervalMs: 50, timeoutMs: 60 }],
      ['jitterRatio is 1', { enabled: true, jitterRatio: 1 }],
      ['intervalMs is Infinity', { enabled: true, intervalMs: Infinity }],
      ['intervalMs with jitter is above the timer maximum', { enabled: true, intervalMs: 2_147_483_647, jitterRatio: 0.2 }],
    ])('throws when the poll is enabled and %s', function (_case, jobStatusPoll: IJobStatusPollOptions) {
      expect(() => createHandler(jobStatusPoll)).toThrow(/jobStatusPoll/);
    });
  });

  describe('Sad Path', function () {
    it('ignores a failed poll without retrying it, and fires on the next poll', async function () {
      const handler = createHandler(pollOptions);
      const task = await startTask(handler);
      const answeredAt: number[] = [];
      jobStatusRequest(task).reply(() => {
        answeredAt.push(Date.now());
        return [StatusCodes.INTERNAL_SERVER_ERROR, { message: 'boom' }];
      });
      jobStatusRequest(task).reply(() => {
        answeredAt.push(Date.now());
        return [StatusCodes.OK, createJob({ id: task.jobId, status: OperationStatus.ABORTED })];
      });

      const signal = handler.getSignal(task.id);
      await waitFor(() => signal?.aborted === true);

      // A retry would come right after the 500; the next poll comes one interval later.
      expect(answeredAt).toHaveLength(2);
      expect(answeredAt[1] - answeredAt[0]).toBeGreaterThanOrEqual(POLL_INTERVAL_MS * 0.8);
      await finishTask(handler, task);
    });

    it('gives up on a poll that takes longer than timeoutMs, and fires on the next poll', async function () {
      const handler = createHandler(pollOptions);
      const task = await startTask(handler);
      jobStatusRequest(task)
        .delay(2000)
        .reply(StatusCodes.OK, createJob({ id: task.jobId }));
      jobStatusRequest(task).reply(StatusCodes.OK, createJob({ id: task.jobId, status: OperationStatus.ABORTED }));

      const signal = handler.getSignal(task.id);
      // Without the timeout, the poller would still be waiting on the slow answer.
      await waitFor(() => signal?.aborted === true, 500);

      expect(signal?.reason).toMatchObject({ reason: 'JobAborted' });
      await finishTask(handler, task);
    });
  });

  describe('Reporting after the signal fired', function () {
    /** Starts a task and waits until the poll fires its signal: Aborted, Expired, or 404 (job gone). */
    async function cancelledTask(
      handler: TaskHandler,
      answer: OperationStatus.ABORTED | OperationStatus.EXPIRED | StatusCodes.NOT_FOUND
    ): Promise<ITaskResponse<unknown>> {
      const task = await startTask(handler);
      if (answer === StatusCodes.NOT_FOUND) {
        jobStatusRequest(task).reply(StatusCodes.NOT_FOUND, { message: 'Job not found' });
      } else {
        jobStatusRequest(task).reply(StatusCodes.OK, createJob({ id: task.jobId, status: answer }));
      }
      await waitFor(() => handler.getSignal(task.id)?.aborted === true);
      return task;
    }

    it('ack still reports Completed: the work did finish', async function () {
      const handler = createHandler(pollOptions);
      const task = await cancelledTask(handler, OperationStatus.ABORTED);
      const updates = captureTaskUpdates(task);

      await handler.ack(task.jobId, task.id);

      expect(updates).toEqual([{ status: OperationStatus.COMPLETED, percentage: 100 }]);
    });

    it.each([
      ['recoverable', true],
      ['unrecoverable', false],
    ])('a %s reject reports Aborted, not a retry or a failure', async function (_case, isRecoverable) {
      const handler = createHandler(pollOptions);
      const task = await cancelledTask(handler, OperationStatus.ABORTED);
      const updates = captureTaskUpdates(task);
      const taskRead = nock(JOB_MANAGER_URL).get(`/jobs/${task.jobId}/tasks/${task.id}`).reply(StatusCodes.OK, task);

      await handler.reject(task.jobId, task.id, isRecoverable, 'stopped at a checkpoint');

      expect(updates).toEqual([{ status: OperationStatus.ABORTED, reason: 'stopped at a checkpoint' }]);
      expect(taskRead.isDone()).toBe(false);
    });

    it('reject reports Expired when the job expired, matching what job-manager set', async function () {
      const handler = createHandler(pollOptions);
      const task = await cancelledTask(handler, OperationStatus.EXPIRED);
      const updates = captureTaskUpdates(task);

      await handler.reject(task.jobId, task.id, true, 'stopped at a checkpoint');

      expect(updates).toEqual([{ status: OperationStatus.EXPIRED, reason: 'stopped at a checkpoint' }]);
    });

    it('reject sends nothing when the job is gone', async function () {
      const handler = createHandler(pollOptions);
      const task = await cancelledTask(handler, StatusCodes.NOT_FOUND);
      const updates = captureTaskUpdates(task);

      await expect(handler.reject(task.jobId, task.id, true)).resolves.toBeUndefined();

      expect(updates).toEqual([]);
      expect(handler.getSignal(task.id)).toBeUndefined();
    });

    it('ack skips the Completed update, without throwing, when the job was deleted while the task ran', async function () {
      const handler = createHandler(pollOptions);
      const task = await cancelledTask(handler, StatusCodes.NOT_FOUND);
      const taskUpdate = nock(JOB_MANAGER_URL)
        .put(`/jobs/${task.jobId}/tasks/${task.id}`)
        .reply(StatusCodes.NOT_FOUND, { message: 'Task not found' });

      await expect(handler.ack(task.jobId, task.id)).resolves.toBeUndefined();

      expect(taskUpdate.isDone()).toBe(false);
      expect(handler.getSignal(task.id)).toBeUndefined();
    });
  });

  describe('A final update that fails after the signal fired', function () {
    async function abortedTask(handler: TaskHandler): Promise<ITaskResponse<unknown>> {
      const task = await startTask(handler);
      jobStatusRequest(task).reply(StatusCodes.OK, createJob({ id: task.jobId, status: OperationStatus.ABORTED }));
      await waitFor(() => handler.getSignal(task.id)?.aborted === true);
      return task;
    }

    it("keeps the fired signal when ack's update fails, so the worker's reject still reports Aborted", async function () {
      const handler = createHandler(pollOptions);
      const task = await abortedTask(handler);
      const updates = flakyTaskUpdates(task);

      await expect(handler.ack(task.jobId, task.id)).rejects.toThrow();
      expect(handler.getSignal(task.id)?.aborted).toBe(true);

      updates.recover();
      await handler.reject(task.jobId, task.id, true, 'ack failed');

      expect(updates.accepted).toEqual([{ status: OperationStatus.ABORTED, reason: 'ack failed' }]);
      expect(handler.getSignal(task.id)).toBeUndefined();
    });

    it('forgets the signal when the cancelled report fails: reject is the last call for a task', async function () {
      const handler = createHandler(pollOptions);
      const task = await abortedTask(handler);
      flakyTaskUpdates(task);

      await expect(handler.reject(task.jobId, task.id, true, 'stopped at a checkpoint')).rejects.toThrow();

      expect(handler.getSignal(task.id)).toBeUndefined();
    });
  });

  describe.each([
    ['off', { enabled: false }],
    ['on', pollOptions],
  ])('A final update that fails with the poll %s and the signal not fired', function (_case, options) {
    async function runningTask(handler: TaskHandler): Promise<ITaskResponse<unknown>> {
      const task = await startTask(handler);
      jobStatusRequest(task)
        .reply(StatusCodes.OK, createJob({ id: task.jobId, status: OperationStatus.IN_PROGRESS }))
        .persist();
      return task;
    }

    it("forgets the task when ack's update fails, and a following reject still asks for a retry", async function () {
      const handler = createHandler(options);
      const task = await runningTask(handler);
      const updates = flakyTaskUpdates(task);
      nock(JOB_MANAGER_URL).get(`/jobs/${task.jobId}/tasks/${task.id}`).reply(StatusCodes.OK, task);

      await expect(handler.ack(task.jobId, task.id)).rejects.toThrow();
      expect(handler.getSignal(task.id)).toBeUndefined();

      updates.recover();
      await handler.reject(task.jobId, task.id, true, 'ack failed');

      expect(updates.accepted).toEqual([{ status: OperationStatus.PENDING, attempts: task.attempts + 1, reason: 'ack failed' }]);
    });

    it("forgets the task when reject's update fails", async function () {
      const handler = createHandler(options);
      const task = await runningTask(handler);
      flakyTaskUpdates(task);

      await expect(handler.reject(task.jobId, task.id, false, 'bad parameters')).rejects.toThrow();

      expect(handler.getSignal(task.id)).toBeUndefined();
    });

    it('forgets the task when a recoverable reject cannot read the task', async function () {
      const handler = createHandler(options);
      const task = await runningTask(handler);
      nock(JOB_MANAGER_URL).get(`/jobs/${task.jobId}/tasks/${task.id}`).reply(StatusCodes.SERVICE_UNAVAILABLE, {}).persist();

      await expect(handler.reject(task.jobId, task.id, true, 'tile read failed')).rejects.toThrow();

      expect(handler.getSignal(task.id)).toBeUndefined();
    });
  });

  describe('reject with the poll on but the signal not fired (unchanged behaviour)', function () {
    async function runningTask(handler: TaskHandler): Promise<ITaskResponse<unknown>> {
      const task = await startTask(handler);
      let polls = 0;
      jobStatusRequest(task)
        .reply(() => {
          polls++;
          return [StatusCodes.OK, createJob({ id: task.jobId, status: OperationStatus.IN_PROGRESS })];
        })
        .persist();
      await waitFor(() => polls >= 1);
      return task;
    }

    it('a recoverable reject reads the task and sends Pending with one more attempt', async function () {
      const handler = createHandler(pollOptions);
      const task = await runningTask(handler);
      const updates = captureTaskUpdates(task);
      const taskRead = nock(JOB_MANAGER_URL).get(`/jobs/${task.jobId}/tasks/${task.id}`).reply(StatusCodes.OK, task);

      await handler.reject(task.jobId, task.id, true, 'tile read failed');

      expect(taskRead.isDone()).toBe(true);
      expect(updates).toEqual([{ status: OperationStatus.PENDING, attempts: task.attempts + 1, reason: 'tile read failed' }]);
      expect(handler.getSignal(task.id)).toBeUndefined();
    });

    it('an unrecoverable reject sends Failed', async function () {
      const handler = createHandler(pollOptions);
      const task = await runningTask(handler);
      const updates = captureTaskUpdates(task);

      await handler.reject(task.jobId, task.id, false, 'bad parameters');

      expect(updates).toEqual([{ status: OperationStatus.FAILED, reason: 'bad parameters' }]);
      expect(handler.getSignal(task.id)).toBeUndefined();
    });
  });

  describe('A poll that answers after the task ended', function () {
    it('does not fire the signal when an Aborted answer arrives after ack', async function () {
      const handler = createHandler({ enabled: true, intervalMs: POLL_INTERVAL_MS, timeoutMs: POLL_INTERVAL_MS, jitterRatio: 0 });
      const task = await startTask(handler);
      const signal = handler.getSignal(task.id);
      let polls = 0;
      jobStatusRequest(task)
        .delay(30)
        .reply(() => {
          polls++;
          return [StatusCodes.OK, createJob({ id: task.jobId, status: OperationStatus.ABORTED })];
        });
      await waitFor(() => polls >= 1);

      await finishTask(handler, task);
      await sleep(QUIET_PERIOD_MS);

      expect(signal?.aborted).toBe(false);
      expect(polls).toBe(1);
    });
  });

  describe('reject with the poll off (unchanged behaviour)', function () {
    it('a recoverable reject reads the task and sends Pending with one more attempt', async function () {
      const handler = createHandler();
      const task = await startTask(handler);
      const updates = captureTaskUpdates(task);
      const taskRead = nock(JOB_MANAGER_URL).get(`/jobs/${task.jobId}/tasks/${task.id}`).reply(StatusCodes.OK, task);

      await handler.reject(task.jobId, task.id, true, 'tile read failed');

      expect(taskRead.isDone()).toBe(true);
      expect(updates).toEqual([{ status: OperationStatus.PENDING, attempts: task.attempts + 1, reason: 'tile read failed' }]);
    });

    it('an unrecoverable reject sends Failed', async function () {
      const handler = createHandler();
      const task = await startTask(handler);
      const updates = captureTaskUpdates(task);

      await handler.reject(task.jobId, task.id, false, 'bad parameters');

      expect(updates).toEqual([{ status: OperationStatus.FAILED, reason: 'bad parameters' }]);
    });
  });

  describe('Same task taken twice', function () {
    it('stops the earlier poll when the same task id is dequeued again', async function () {
      const handler = createHandler(pollOptions);
      const task = await startTask(handler);
      let polls = 0;
      jobStatusRequest(task)
        .reply(() => {
          polls++;
          return [StatusCodes.OK, createJob({ id: task.jobId })];
        })
        .persist();
      nock(JOB_MANAGER_URL)
        .post(/\/startPending$/)
        .reply(StatusCodes.OK, task);
      await handler.dequeue('anyJobType', task.type);
      await waitFor(() => polls >= 2);

      await finishTask(handler, task);
      const pollsAtAck = polls;
      await sleep(QUIET_PERIOD_MS);

      expect(polls).toBe(pollsAtAck);
    });
  });
});
