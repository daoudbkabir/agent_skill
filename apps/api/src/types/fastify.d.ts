import "fastify";
import type { TaskRepository } from "../modules/tasks/repository.js";
import type { PersistenceMode } from "../modules/persistence/runtime.js";

declare module "fastify" {
  interface FastifyInstance {
    taskRepository: TaskRepository;
    persistenceMode: PersistenceMode;
  }
}
