import { setTimeout as sleep } from 'node:timers/promises';
import { StatusCodes } from 'http-status-codes';
import nock from 'nock';
import { IAbortPollOptions, TaskAbortedError } from '../../src/models/abort';
import { ITaskResponse, OperationStatus } from '../../src/models/dataTypes';
import { createJob } from '../helpers/mockData';
import { waitFor } from '../helpers/utils';
import { JOB_MANAGER_URL, createHandler, finishTask, setupNock, startTask } from '../helpers/taskHandlerHarness';

const POLL_INTERVAL_MS = 50;
const pollOptions: IAbortPollOptions = { enabled: true, intervalMs: POLL_INTERVAL_MS, timeoutMs: 25, jitterRatio: 0 };
// Long enough for 3 polls: used to show that something does NOT happen.
const QUIET_PERIOD_MS = POLL_INTERVAL_MS * 3;

describe('TaskHandler abort signal', function () {
  setupNock();

  function jobStatusRequest(task: ITaskResponse<unknown>): nock.Interceptor {
    return nock(JOB_MANAGER_URL).get(`/jobs/${task.jobId}`).query({ shouldReturnTasks: 'false' });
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

      expect(signal?.reason).toBeInstanceOf(TaskAbortedError);
      expect(signal?.reason).toMatchObject({ reason, jobId: task.jobId, taskId: task.id });
      expect(() => signal?.throwIfAborted()).toThrow(TaskAbortedError);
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
    ])('throws when the poll is enabled and %s', function (_case, abortPoll: IAbortPollOptions) {
      expect(() => createHandler(abortPoll)).toThrow(/abortPoll/);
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
});
