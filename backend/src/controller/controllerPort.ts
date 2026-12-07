import type {
  ControllerAction,
  ControllerCommandRecord,
} from "../domain/types";

export interface ControllerResponse {
  action: Exclude<ControllerAction, "DELAYED_ACK">;
  command_id: string | null;
  reason: string | null;
  automatic: boolean;
}

export interface ControllerPort {
  dispatch(
    command: ControllerCommandRecord,
    autoAck: boolean,
  ): ControllerResponse | null;

  /** Maps a simulator action to the controller response it produces. */
  respond(
    action: ControllerAction,
    commandId: string | null,
    reason?: string | null,
  ): ControllerResponse;
}

export class SimulatedControllerPort implements ControllerPort {
  dispatch(
    command: ControllerCommandRecord,
    autoAck: boolean,
  ): ControllerResponse | null {
    if (!autoAck) {
      return null;
    }

    return {
      action: "ACK",
      command_id: command.command_id,
      reason: "auto_ack",
      automatic: true,
    };
  }

  respond(
    action: ControllerAction,
    commandId: string | null,
    reason: string | null = null,
  ): ControllerResponse {
    return {
      action: action === "DELAYED_ACK" ? "ACK" : action,
      command_id: commandId,
      reason: reason ?? (action === "DELAYED_ACK" ? "delayed_ack" : null),
      automatic: false,
    };
  }
}
