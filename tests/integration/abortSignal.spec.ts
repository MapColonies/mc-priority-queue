import { faker } from '@faker-js/faker';
import nock, { cleanAll, disableNetConnect, enableNetConnect } from 'nock';
import { TaskHandler } from '../../src/taskHandler';
import { IAbortPollOptions } from '../../src/models/abort';
import { createTask } from '../helpers/mockData';
import { silentLogger } from '../helpers/utils';

const JOB_MANAGER_URL = 'http://job-manager.test';
const HEARTBEAT_URL = 'http://heartbeat-manager.test';
const HEARTBEAT_INTERVAL_MS = 1000;
const DEQUEUE_INTERVAL_MS = 10;
// Retries are on, so a test can show that the abort poll itself never retries.
const retryConfig = { attempts: 3, delay: 0, shouldResetTimeout: true };

describe('TaskHandler abort signal', function () {
  beforeAll(function () {
    disableNetConnect();
  });

  afterAll(function () {
    enableNetConnect();
  });

  beforeEach(function () {
    nock(HEARTBEAT_URL)
      .persist()
      .post(/^\/heartbeat\//)
      .reply(200, {});
  });

  afterEach(function () {
    cleanAll();
  });

  function createHandler(abortPoll?: IAbortPollOptions): TaskHandler {
    return new TaskHandler(
      silentLogger,
      JOB_MANAGER_URL,
      HEARTBEAT_URL,
      DEQUEUE_INTERVAL_MS,
      HEARTBEAT_INTERVAL_MS,
      retryConfig,
      undefined,
      undefined,
      undefined,
      undefined,
      abortPoll
    );
  }

  describe('test setup', function () {
    it('dequeues a task and acks it', async function () {
      const handler = createHandler();
      const jobType = faker.word.noun();
      const task = createTask();
      const jobManager = nock(JOB_MANAGER_URL)
        .post(`/tasks/${jobType}/${task.type}/startPending`)
        .reply(200, task)
        .put(`/jobs/${task.jobId}/tasks/${task.id}`, { status: 'Completed', percentage: 100 })
        .reply(200, {});

      const dequeued = await handler.dequeue(jobType, task.type);
      await handler.ack(task.jobId, task.id);

      expect(dequeued).toEqual(task);
      expect(jobManager.isDone()).toBe(true);
    });
  });

  describe('abortPoll options', function () {
    it.each([
      ['intervalMs is 0', { enabled: true, intervalMs: 0 }],
      ['timeoutMs is longer than intervalMs', { enabled: true, intervalMs: 50, timeoutMs: 60 }],
      ['jitterRatio is 1', { enabled: true, jitterRatio: 1 }],
    ])('throws when the poll is enabled and %s', function (_case, abortPoll: IAbortPollOptions) {
      expect(() => createHandler(abortPoll)).toThrow(/abortPoll/);
    });

    it('accepts a short interval when no timeout is given', function () {
      expect(() => createHandler({ enabled: true, intervalMs: 3000 })).not.toThrow();
    });

    it('does not check the other values while the poll is off', function () {
      expect(() => createHandler({ enabled: false, intervalMs: 0, jitterRatio: 1 })).not.toThrow();
    });
  });
});
