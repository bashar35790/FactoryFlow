import type { EpochMs } from "../domain/types";
import { ControllerService } from "./controllerService";
import { JunctionActor } from "./junctionActor";
import { JunctionCoordinator } from "./junctionCoordinator";
import { JunctionEventHub } from "./junctionEventHub";
import { JunctionService } from "./junctionService";
import { TimerManager } from "./timerManager";
import type { JunctionRepository } from "../persistence/junctionRepository";

export interface BackendRuntimeOptions {
  repository: JunctionRepository;
  now?: () => EpochMs;
  heartbeat_ms?: number;
  onError?: (error: unknown) => void;
}

export interface BackendRuntime {
  coordinator: JunctionCoordinator;
  timers: TimerManager;
  actor: JunctionActor;
  controllerService: ControllerService;
  junctionService: JunctionService;
  events: JunctionEventHub;
}

export function createBackendRuntime(
  options: BackendRuntimeOptions,
): BackendRuntime {
  const { repository, now, heartbeat_ms, onError } = options;
  const coordinator = new JunctionCoordinator();
  const events = new JunctionEventHub({ heartbeat_ms, onError });

  const timers = new TimerManager({
    coordinator,
    loadSnapshot: (junctionId) => repository.getJunctionSnapshot(junctionId),
    driver: now === undefined ? undefined : { now },
    onError,
  });

  const actor = new JunctionActor({
    coordinator,
    store: repository,
    now,
    events,
    onEventError: onError,
  });

  const controllerService = new ControllerService({
    actor,
    timers,
    now,
    onLateResponse: (info) => {
      onError?.(
        new Error(
          `Late controller ${info.action} for ${info.junction_id} (${info.reason})`,
        ),
      );
    },
  });

  const junctionService = new JunctionService({
    store: repository,
    actor,
    controller: controllerService,
    timers,
    coordinator,
    now,
    onError,
  });

  return { coordinator, timers, actor, controllerService, junctionService, events };
}
