import { faker } from '@faker-js/faker';
import { IJobResponse, ITaskResponse, OperationStatus } from '../../src/models/dataTypes';

const MAX_PRIORITY = 1000;
const MAX_ATTEMPTS = 3;
const MAX_PERCENTAGE = 100;
const MAX_TASK_COUNT = 50;

function createTask<P = Record<string, unknown>>(overrides: Partial<ITaskResponse<P>> = {}): ITaskResponse<P> {
  const created = faker.date.recent();
  return {
    id: faker.string.uuid(),
    jobId: faker.string.uuid(),
    type: faker.word.noun(),
    description: faker.lorem.sentence(),
    parameters: {} as P,
    created: created.toISOString(),
    updated: faker.date.between({ from: created, to: new Date() }).toISOString(),
    status: OperationStatus.IN_PROGRESS,
    percentage: faker.number.int({ max: MAX_PERCENTAGE }),
    reason: '',
    attempts: faker.number.int({ max: MAX_ATTEMPTS }),
    resettable: faker.datatype.boolean(),
    ...overrides,
  };
}

function createJob<T = Record<string, unknown>, P = Record<string, unknown>>(overrides: Partial<IJobResponse<T, P>> = {}): IJobResponse<T, P> {
  const created = faker.date.recent();
  const taskCount = faker.number.int({ min: 1, max: MAX_TASK_COUNT });
  return {
    id: faker.string.uuid(),
    resourceId: faker.word.noun(),
    version: faker.system.semver(),
    type: faker.word.noun(),
    description: faker.lorem.sentence(),
    parameters: {} as T,
    reason: '',
    created: created.toISOString(),
    updated: faker.date.between({ from: created, to: new Date() }).toISOString(),
    status: OperationStatus.IN_PROGRESS,
    percentage: faker.number.int({ max: MAX_PERCENTAGE }),
    isCleaned: false,
    priority: faker.number.int({ max: MAX_PRIORITY }),
    internalId: faker.string.uuid(),
    producerName: faker.person.fullName(),
    productName: faker.word.noun(),
    productType: faker.word.noun(),
    domain: faker.word.noun(),
    taskCount,
    completedTasks: 0,
    failedTasks: 0,
    expiredTasks: 0,
    pendingTasks: taskCount - 1,
    inProgressTasks: 1,
    abortedTasks: 0,
    ...overrides,
  };
}

export { createTask, createJob };
