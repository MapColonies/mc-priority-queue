import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import { faker } from '@faker-js/faker';
import { StatusCodes } from 'http-status-codes';
import nock, { abortPendingRequests, cleanAll, disableNetConnect, enableNetConnect } from 'nock';
import { TaskHandler } from '../../src/taskHandler';
import { IJobStatusPollOptions } from '../../src/models/cancellation';
import { ITaskResponse } from '../../src/models/dataTypes';
import { createTask } from './mockData';
import { silentLogger } from './utils';

const JOB_MANAGER_URL = 'http://job-manager.test';
const HEARTBEAT_URL = 'http://heartbeat-manager.test';
const HEARTBEAT_INTERVAL_MS = 1000;
const DEQUEUE_INTERVAL_MS = 10;
const retryConfig = { attempts: 3, delay: 0, shouldResetTimeout: true };

const startedTasks: { handler: TaskHandler; taskId: string }[] = [];

/** Call inside a describe: blocks real network, answers every heartbeat, and clears nock after each test. */
function setupNock(): void {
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
      .reply(StatusCodes.OK, {});
  });

  afterEach(async function () {
    // Stops the heartbeat of every task a test started.
    await Promise.all(startedTasks.splice(0).map(async ({ handler, taskId }) => handler.heartbeatClient.stop(taskId)));
    abortPendingRequests();
    cleanAll();
  });
}

function createHandler(jobStatusPoll?: IJobStatusPollOptions): TaskHandler {
  return new TaskHandler(silentLogger, {
    jobManagerBaseUrl: JOB_MANAGER_URL,
    heartbeatUrl: HEARTBEAT_URL,
    dequeueIntervalMs: DEQUEUE_INTERVAL_MS,
    heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
    httpRetryConfig: retryConfig,
    jobStatusPoll,
  });
}

/** Dequeues a new task through the handler, so its heartbeat and cancellation watch start. */
async function startTask(handler: TaskHandler): Promise<ITaskResponse<unknown>> {
  const jobType = faker.word.noun();
  const task = createTask();
  nock(JOB_MANAGER_URL).post(`/tasks/${jobType}/${task.type}/startPending`).reply(StatusCodes.OK, task);
  await handler.dequeue(jobType, task.type);
  startedTasks.push({ handler, taskId: task.id });
  return task;
}

/** Acks the task so its heartbeat and poll stop before the test ends. */
async function finishTask(handler: TaskHandler, task: ITaskResponse<unknown>): Promise<void> {
  nock(JOB_MANAGER_URL).put(`/jobs/${task.jobId}/tasks/${task.id}`).reply(StatusCodes.OK, {});
  await handler.ack(task.jobId, task.id);
}

export { JOB_MANAGER_URL, setupNock, createHandler, startTask, finishTask };
