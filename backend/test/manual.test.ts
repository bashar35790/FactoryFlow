import { describe, expect, it } from "vitest";
import {
  ManualOverrideConflictError,
  onManualGreenRequest,
  onManualOverrideExpired,
  onReturnToAutomatic,
} from "../src/domain/manual";
import type { ManualOverrideRejectionCode } from "../src/domain/manual";
import { assertSafetyInvariants } from "../src/domain/safety";
import type { JunctionSnapshot, Mode } from "../src/domain/types";
import {
  ALL_RED_MS,
  MANUAL_OVERRIDE_TTL_MS,
  YELLOW_MS,
} from "../src/domain/types";
import { makeAllRedSnapshot, makeJunctionSnapshot } from "./domainFixtures";

const NOW = 3_000_000;

function expectConflict(
  fn: () => void,
  code: ManualOverrideRejectionCode,
): ManualOverrideConflictError {
  let error: unknown;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }

  expect(error).toBeInstanceOf(ManualOverrideConflictError);
  const conflict = error as ManualOverrideConflictError;
  expect(conflict.code).toBe(code);
  expect(conflict.auditEntry.event_type).toBe("MANUAL_OVERRIDE_REJECTED");
  expect(conflict.auditEntry.metadata).toMatchObject({
    rejection_reason: code,
  });
  return conflict;
}

function makeManualState(
  overrides: Partial<JunctionSnapshot> = {},
): JunctionSnapshot {
  return makeJunctionSnapshot({
    mode: "MANUAL",
    manual_corridor: "NORTH_SOUTH",
    manual_expires_at: NOW + MANUAL_OVERRIDE_TTL_MS,
    ...overrides,
  });
}

describe("onManualGreenRequest", () => {
  it("starts a safe switch to the opposite corridor and enters MANUAL", () => {
    const state = makeJunctionSnapshot();

    const result = onManualGreenRequest(state, "EAST", NOW, {
      operator_id: "op-1",
      reason: "Oversized delivery escort",
    });

    expect(result.nextState.mode).toBe("MANUAL");
    expect(result.nextState.manual_corridor).toBe("EAST_WEST");
    expect(result.nextState.manual_expires_at).toBe(
      NOW + MANUAL_OVERRIDE_TTL_MS,
    );
    expect(result.nextState.transition_state).toBe("YELLOW_CLEARANCE");
    expect(result.nextState.target_corridor).toBe("EAST_WEST");
    expect(result.nextState.desired_ns_signal).toBe("YELLOW");
    expect(result.nextState.desired_ew_signal).toBe("RED");
    expect(result.deadlines.transition_deadline_at).toBe(NOW + YELLOW_MS);
    expect(result.controllerIntents).toHaveLength(1);

    expect(result.auditEntries[0]).toMatchObject({
      event_type: "MANUAL_OVERRIDE",
      direction: "EAST_WEST",
      actor: "OPERATOR",
      mode: "MANUAL",
    });
    expect(result.auditEntries[0]?.metadata).toMatchObject({
      action: "MANUAL_GREEN_REQUEST",
      operator_id: "op-1",
      manual_expires_at: NOW + MANUAL_OVERRIDE_TTL_MS,
    });
    assertSafetyInvariants(result.nextState);
  });

  it("refreshes the TTL when the same corridor is already GREEN in MANUAL mode", () => {
    const state = makeManualState({
      manual_expires_at: NOW + 1_000,
    });

    const result = onManualGreenRequest(state, "NORTH", NOW);

    expect(result.nextState.mode).toBe("MANUAL");
    expect(result.nextState.transition_state).toBe("IDLE");
    expect(result.nextState.target_corridor).toBeNull();
    expect(result.nextState.manual_expires_at).toBe(
      NOW + MANUAL_OVERRIDE_TTL_MS,
    );
    expect(result.controllerIntents).toHaveLength(0);
    expect(result.auditEntries[0]?.metadata).toMatchObject({
      action: "MANUAL_GREEN_REFRESH",
    });
    assertSafetyInvariants(result.nextState);
  });

  it("switches to the opposite corridor from MANUAL + IDLE", () => {
    const state = makeManualState();

    const result = onManualGreenRequest(state, "EAST", NOW);

    expect(result.nextState.mode).toBe("MANUAL");
    expect(result.nextState.manual_corridor).toBe("EAST_WEST");
    expect(result.nextState.transition_state).toBe("YELLOW_CLEARANCE");
    expect(result.nextState.target_corridor).toBe("EAST_WEST");
    expect(result.nextState.manual_expires_at).toBe(
      NOW + MANUAL_OVERRIDE_TTL_MS,
    );
    assertSafetyInvariants(result.nextState);
  });

  it("enters MANUAL mode when the junction is ALL_RED and respects clearance", () => {
    const state = makeAllRedSnapshot();

    const result = onManualGreenRequest(state, "NORTH", NOW);

    expect(result.nextState.mode).toBe("MANUAL");
    expect(result.nextState.transition_state).toBe("ALL_RED_CLEARANCE");
    expect(result.nextState.target_corridor).toBe("NORTH_SOUTH");
    expect(result.nextState.actual_ns_signal).toBe("RED");
    expect(result.nextState.actual_ew_signal).toBe("RED");
    expect(result.deadlines.transition_deadline_at).toBe(NOW + ALL_RED_MS);
    assertSafetyInvariants(result.nextState);
  });

  it("engages MANUAL without a switch when requesting the current GREEN from AUTOMATIC", () => {
    const state = makeJunctionSnapshot();

    const result = onManualGreenRequest(state, "NORTH", NOW);

    expect(result.nextState.mode).toBe("MANUAL");
    expect(result.nextState.manual_corridor).toBe("NORTH_SOUTH");
    expect(result.nextState.transition_state).toBe("IDLE");
    expect(result.controllerIntents).toHaveLength(0);
    expect(result.auditEntries[0]?.metadata).toMatchObject({
      action: "MANUAL_GREEN_REFRESH",
    });
  });

  it("rejects a request while a transition is in progress", () => {
    const inTransition = onManualGreenRequest(
      makeJunctionSnapshot(),
      "EAST",
      NOW,
    ).nextState;

    const conflict = expectConflict(
      () => onManualGreenRequest(inTransition, "NORTH", NOW + 100),
      "TRANSITION_IN_PROGRESS",
    );

    expect(conflict.auditEntry.mode).toBe("MANUAL");
    expect(conflict.message).toMatch(/Transition in progress/);
  });

  it("rejects a request during EMERGENCY", () => {
    const state = makeAllRedSnapshot({
      mode: "EMERGENCY",
      emergency_corridor: "NORTH_SOUTH",
    });

    const conflict = expectConflict(
      () => onManualGreenRequest(state, "EAST", NOW),
      "EMERGENCY_ACTIVE",
    );

    expect(conflict.auditEntry.mode).toBe("EMERGENCY");
  });

  it.each<Mode>(["DEGRADED", "FAIL_SAFE"])(
    "rejects a request during %s",
    (mode) => {
      const state = makeAllRedSnapshot({ mode });

      const conflict = expectConflict(
        () => onManualGreenRequest(state, "NORTH", NOW),
        "FAULT_MODE",
      );

      expect(conflict.auditEntry.mode).toBe(mode);
    },
  );
});

describe("onManualOverrideExpired", () => {
  it("is a no-op before the deadline", () => {
    const state = makeManualState({
      manual_expires_at: NOW + MANUAL_OVERRIDE_TTL_MS,
    });

    const result = onManualOverrideExpired(
      state,
      NOW + MANUAL_OVERRIDE_TTL_MS - 1,
    );

    expect(result.nextState).toBe(state);
    expect(result.auditEntries).toHaveLength(0);
  });

  it("returns to AUTOMATIC at the deadline and audits expiration", () => {
    const state = makeManualState();

    const result = onManualOverrideExpired(
      state,
      NOW + MANUAL_OVERRIDE_TTL_MS,
    );

    expect(result.nextState.mode).toBe("AUTOMATIC");
    expect(result.nextState.manual_corridor).toBeNull();
    expect(result.nextState.manual_expires_at).toBeNull();
    expect(result.deadlines.manual_expires_at).toBeNull();
    expect(result.auditEntries[0]).toMatchObject({
      event_type: "MANUAL_OVERRIDE_EXPIRED",
      actor: "SYSTEM",
      mode: "AUTOMATIC",
    });
    assertSafetyInvariants(result.nextState);
  });

  it("does not shorten an in-progress clearance on expiration", () => {
    const manualSwitch = onManualGreenRequest(
      makeJunctionSnapshot(),
      "EAST",
      NOW,
    ).nextState;
    const state = { ...manualSwitch, manual_expires_at: NOW + 1_000 };

    const result = onManualOverrideExpired(state, NOW + 1_000);

    expect(result.nextState.mode).toBe("AUTOMATIC");
    expect(result.nextState.transition_state).toBe("YELLOW_CLEARANCE");
    expect(result.nextState.target_corridor).toBe("EAST_WEST");
    expect(result.nextState.transition_deadline_at).toBe(NOW + YELLOW_MS);
    expect(result.nextState.manual_expires_at).toBeNull();
    assertSafetyInvariants(result.nextState);
  });

  it("is an idempotent no-op outside MANUAL mode", () => {
    const state = makeJunctionSnapshot();

    const result = onManualOverrideExpired(state, NOW);

    expect(result.nextState).toBe(state);
    expect(result.auditEntries).toHaveLength(0);
  });
});

describe("onReturnToAutomatic", () => {
  it("ends manual mode early and audits the mode change", () => {
    const state = makeManualState();

    const result = onReturnToAutomatic(state, NOW, { operator_id: "op-2" });

    expect(result.nextState.mode).toBe("AUTOMATIC");
    expect(result.nextState.manual_corridor).toBeNull();
    expect(result.nextState.manual_expires_at).toBeNull();
    expect(result.deadlines.manual_expires_at).toBeNull();
    expect(result.auditEntries[0]).toMatchObject({
      event_type: "MODE_CHANGE",
      actor: "OPERATOR",
      mode: "AUTOMATIC",
    });
    expect(result.auditEntries[0]?.metadata).toMatchObject({
      action: "RETURN_TO_AUTOMATIC",
      operator_id: "op-2",
    });
    assertSafetyInvariants(result.nextState);
  });

  it("allows early return during an in-progress clearance without skipping it", () => {
    const manualSwitch = onManualGreenRequest(
      makeJunctionSnapshot(),
      "EAST",
      NOW,
    ).nextState;

    const result = onReturnToAutomatic(manualSwitch, NOW + 100);

    expect(result.nextState.mode).toBe("AUTOMATIC");
    expect(result.nextState.transition_state).toBe("YELLOW_CLEARANCE");
    expect(result.nextState.target_corridor).toBe("EAST_WEST");
    expect(result.nextState.transition_deadline_at).toBe(NOW + YELLOW_MS);
    assertSafetyInvariants(result.nextState);
  });

  it("is an idempotent no-op in AUTOMATIC mode", () => {
    const state = makeJunctionSnapshot();

    const result = onReturnToAutomatic(state, NOW);

    expect(result.nextState).toBe(state);
    expect(result.auditEntries).toHaveLength(0);
  });

  it("rejects RETURN_TO_AUTOMATIC during EMERGENCY", () => {
    const state = makeAllRedSnapshot({
      mode: "EMERGENCY",
      emergency_corridor: "NORTH_SOUTH",
    });

    const conflict = expectConflict(
      () => onReturnToAutomatic(state, NOW),
      "EMERGENCY_ACTIVE",
    );

    expect(conflict.auditEntry.mode).toBe("EMERGENCY");
  });

  it.each<Mode>(["DEGRADED", "FAIL_SAFE"])(
    "rejects RETURN_TO_AUTOMATIC during %s",
    (mode) => {
      const state = makeAllRedSnapshot({ mode });

      const conflict = expectConflict(
        () => onReturnToAutomatic(state, NOW),
        "FAULT_MODE",
      );

      expect(conflict.auditEntry.mode).toBe(mode);
    },
  );
});
