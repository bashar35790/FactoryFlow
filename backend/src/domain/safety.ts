import type { Corridor, JunctionSnapshot, Signal, TransitionState } from "./types";

export class SafetyInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafetyInvariantError";
  }
}

export class InvalidTransitionError extends SafetyInvariantError {
  constructor(message: string) {
    super(message);
    this.name = "InvalidTransitionError";
  }
}

export class PrematureTransitionError extends InvalidTransitionError {
  constructor(
    public readonly transition: TransitionState,
    public readonly deadline: number,
    public readonly now: number,
  ) {
    super(
      `${transition} deadline not reached (deadline ${deadline}, now ${now})`,
    );
    this.name = "PrematureTransitionError";
  }
}

const FAULT_MODES: ReadonlySet<JunctionSnapshot["mode"]> = new Set([
  "DEGRADED",
  "FAIL_SAFE",
]);

export function isFaultMode(state: JunctionSnapshot): boolean {
  return FAULT_MODES.has(state.mode);
}

export function assertSafetyInvariants(state: JunctionSnapshot): void {
  if (
    state.desired_ns_signal === "GREEN" &&
    state.desired_ew_signal === "GREEN"
  ) {
    throw new SafetyInvariantError(
      "Conflicting desired GREEN signals: NORTH_SOUTH and EAST_WEST cannot both be GREEN",
    );
  }
  if (
    state.actual_ns_signal === "GREEN" &&
    state.actual_ew_signal === "GREEN"
  ) {
    throw new SafetyInvariantError(
      "Conflicting actual GREEN signals: NORTH_SOUTH and EAST_WEST cannot both be GREEN",
    );
  }

  for (const bucket of state.queue_buckets) {
    if (!Number.isInteger(bucket.count) || bucket.count < 0) {
      throw new SafetyInvariantError(
        `Queue count must be a non-negative integer for ${bucket.direction}/${bucket.vehicle_type}`,
      );
    }
  }

  if (isFaultMode(state)) {
    if (state.desired_ns_signal !== "RED" || state.desired_ew_signal !== "RED") {
      throw new SafetyInvariantError(
        `${state.mode} requires desired signals to be ALL_RED`,
      );
    }
    return;
  }

  if (state.transition_state === "IDLE") {
    if (state.target_corridor !== null) {
      throw new SafetyInvariantError(
        "IDLE state cannot have an active target corridor",
      );
    }
    if (state.transition_deadline_at !== null) {
      throw new SafetyInvariantError(
        "IDLE state cannot have a transition deadline",
      );
    }
    if (
      state.desired_ns_signal !== state.actual_ns_signal ||
      state.desired_ew_signal !== state.actual_ew_signal
    ) {
      throw new SafetyInvariantError(
        "IDLE state requires desired signals to equal actual signals",
      );
    }

    const green = greenCorridor(state, "actual");
    if (green !== null) {
      if (state.active_corridor !== green) {
        throw new SafetyInvariantError(
          `Active corridor must be ${green} while it holds GREEN`,
        );
      }
      if (signalForCorridor(state, otherCorridor(green), "actual") !== "RED") {
        throw new SafetyInvariantError(
          `The non-active corridor must be RED while ${green} is GREEN`,
        );
      }
    }
    return;
  }

  if (state.target_corridor === null) {
    throw new SafetyInvariantError(
      `${state.transition_state} requires a target corridor`,
    );
  }
  if (state.transition_deadline_at === null) {
    throw new SafetyInvariantError(
      `${state.transition_state} requires a transition deadline`,
    );
  }

  const target = state.target_corridor;

  switch (state.transition_state) {
    case "YELLOW_CLEARANCE": {
      if (state.active_corridor === null) {
        throw new SafetyInvariantError(
          "YELLOW_CLEARANCE requires an active corridor",
        );
      }
      if (state.active_corridor === target) {
        throw new SafetyInvariantError(
          "YELLOW_CLEARANCE target must differ from the active corridor",
        );
      }
      if (signalForCorridor(state, state.active_corridor, "desired") !== "YELLOW") {
        throw new SafetyInvariantError(
          "The active corridor must be desired YELLOW during YELLOW_CLEARANCE",
        );
      }
      if (signalForCorridor(state, target, "desired") !== "RED") {
        throw new SafetyInvariantError(
          "The target corridor must remain desired RED during YELLOW_CLEARANCE",
        );
      }

      const activeActual = signalForCorridor(
        state,
        state.active_corridor,
        "actual",
      );
      if (activeActual !== "GREEN" && activeActual !== "YELLOW") {
        throw new SafetyInvariantError(
          "The active corridor must be actual GREEN or YELLOW during YELLOW_CLEARANCE",
        );
      }
      if (signalForCorridor(state, target, "actual") !== "RED") {
        throw new SafetyInvariantError(
          "The target corridor must be actual RED during YELLOW_CLEARANCE",
        );
      }
      break;
    }

    case "ALL_RED_CLEARANCE": {
      if (state.desired_ns_signal !== "RED" || state.desired_ew_signal !== "RED") {
        throw new SafetyInvariantError(
          "ALL_RED_CLEARANCE requires both desired signals to be RED",
        );
      }
      if (
        state.actual_ns_signal === "GREEN" ||
        state.actual_ew_signal === "GREEN"
      ) {
        throw new SafetyInvariantError(
          "ALL_RED_CLEARANCE cannot have an actual GREEN signal",
        );
      }
      if (signalForCorridor(state, target, "actual") !== "RED") {
        throw new SafetyInvariantError(
          "The target corridor must be actual RED during ALL_RED_CLEARANCE",
        );
      }
      if (
        state.active_corridor !== null &&
        state.active_corridor === target
      ) {
        throw new SafetyInvariantError(
          "ALL_RED_CLEARANCE target must differ from the active corridor",
        );
      }
      break;
    }

    case "AWAITING_GREEN_ACK": {
      if (signalForCorridor(state, target, "desired") !== "GREEN") {
        throw new SafetyInvariantError(
          "AWAITING_GREEN_ACK requires the target corridor to be desired GREEN",
        );
      }
      if (signalForCorridor(state, otherCorridor(target), "desired") !== "RED") {
        throw new SafetyInvariantError(
          "AWAITING_GREEN_ACK requires the opposite corridor to be desired RED",
        );
      }
      if (
        state.actual_ns_signal !== "RED" ||
        state.actual_ew_signal !== "RED"
      ) {
        throw new SafetyInvariantError(
          "AWAITING_GREEN_ACK requires actual signals to remain ALL_RED until acknowledged",
        );
      }
      if (
        state.active_corridor !== null &&
        state.active_corridor === target
      ) {
        throw new SafetyInvariantError(
          "The target corridor cannot already be active while awaiting GREEN acknowledgement",
        );
      }
      break;
    }

  }
}


dfskfamr
export function validateTransition(
  from: JunctionSnapshot,
  to: JunctionSnapshot,
): void {
  if (from.id !== to.id) {
    throw new SafetyInvariantError(
      "A transition must keep the same junction id",
    );
  }

  assertSafetyInvariants(from);
  assertSafetyInvariants(to);

  if (isForcedSafeTransition(to)) {
    return;
  }

  const allowed = ALLOWED_TRANSITIONS[from.transition_state];
  if (!allowed.includes(to.transition_state)) {
    throw new InvalidTransitionError(
      `Illegal transition ${from.transition_state} -> ${to.transition_state}`,
    );
  }

  switch (to.transition_state) {
    case "IDLE": {
      if (from.transition_state === "IDLE") {
        const fromGreen = greenCorridor(from, "actual");
        const toGreen = greenCorridor(to, "actual");
        if (fromGreen !== toGreen) {
          throw new InvalidTransitionError(
            `Direct green change from ${fromGreen ?? "ALL_RED"} to ${toGreen ?? "ALL_RED"} is forbidden; GREEN must pass through YELLOW and ALL_RED`,
          );
        }
        if (from.active_corridor !== to.active_corridor) {
          throw new InvalidTransitionError(
            "active_corridor cannot change while the junction stays IDLE",
          );
        }
      } else {
        if (to.active_corridor !== from.target_corridor) {
          throw new InvalidTransitionError(
            "GREEN can only be granted to the transition target corridor",
          );
        }
        if (to.target_corridor !== null) {
          throw new InvalidTransitionError(
            "A completed transition must clear the target corridor",
          );
        }
      }
      break;
    }

    case "YELLOW_CLEARANCE": {
      if (from.transition_state === "IDLE") {
        if (from.active_corridor === null) {
          throw new InvalidTransitionError(
            "YELLOW clearance requires an active GREEN corridor",
          );
        }
        if (greenCorridor(from, "actual") !== from.active_corridor) {
          throw new InvalidTransitionError(
            "YELLOW clearance may only start from the active GREEN corridor",
          );
        }
        if (to.active_corridor !== from.active_corridor) {
          throw new InvalidTransitionError(
            "YELLOW clearance cannot change the active corridor",
          );
        }
        if (
          to.target_corridor === null ||
          to.target_corridor === to.active_corridor
        ) {
          throw new InvalidTransitionError(
            "YELLOW clearance requires a target corridor different from the active corridor",
          );
        }
      } else if (to.active_corridor !== from.active_corridor) {
        throw new InvalidTransitionError(
          "YELLOW clearance cannot change the active corridor",
        );
      }
      break;
    }

    case "ALL_RED_CLEARANCE": {
      if (from.transition_state === "IDLE") {
        if (greenCorridor(from, "actual") !== null) {
          throw new InvalidTransitionError(
            "ALL_RED clearance cannot start while a corridor is GREEN",
          );
        }
        if (to.target_corridor === null) {
          throw new InvalidTransitionError(
            "ALL_RED clearance requires a target corridor",
          );
        }
      } else if (to.active_corridor !== from.active_corridor) {
        throw new InvalidTransitionError(
          "ALL_RED clearance cannot change the active corridor",
        );
      }
      break;
    }

    case "AWAITING_GREEN_ACK": {
      if (from.transition_state !== "ALL_RED_CLEARANCE") {
        throw new InvalidTransitionError(
          "GREEN can only be requested after ALL_RED clearance completes",
        );
      }
      if (to.target_corridor === null) {
        throw new InvalidTransitionError(
          "AWAITING_GREEN_ACK requires a target corridor",
        );
      }
      break;
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const ALLOWED_TRANSITIONS: Readonly<
  Record<TransitionState, readonly TransitionState[]>
> = {
  IDLE: ["IDLE", "YELLOW_CLEARANCE", "ALL_RED_CLEARANCE"],
  YELLOW_CLEARANCE: ["YELLOW_CLEARANCE", "ALL_RED_CLEARANCE"],
  ALL_RED_CLEARANCE: ["ALL_RED_CLEARANCE", "AWAITING_GREEN_ACK"],
  AWAITING_GREEN_ACK: ["AWAITING_GREEN_ACK", "IDLE"],
};

export function otherCorridor(corridor: Corridor): Corridor {
  return corridor === "NORTH_SOUTH" ? "EAST_WEST" : "NORTH_SOUTH";
}

export function signalForCorridor(
  state: JunctionSnapshot,
  corridor: Corridor,
  source: "desired" | "actual",
): Signal {
  if (corridor === "NORTH_SOUTH") {
    return source === "desired"
      ? state.desired_ns_signal
      : state.actual_ns_signal;
  }
  return source === "desired"
    ? state.desired_ew_signal
    : state.actual_ew_signal;
}

export function greenCorridor(
  state: JunctionSnapshot,
  source: "desired" | "actual",
): Corridor | null {
  if (signalForCorridor(state, "NORTH_SOUTH", source) === "GREEN") {
    return "NORTH_SOUTH";
  }
  if (signalForCorridor(state, "EAST_WEST", source) === "GREEN") {
    return "EAST_WEST";
  }
  return null;
}

function isForcedSafeTransition(to: JunctionSnapshot): boolean {
  return (
    isFaultMode(to) &&
    to.desired_ns_signal === "RED" &&
    to.desired_ew_signal === "RED"
  );
}
