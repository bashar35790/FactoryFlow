import express, { type Express, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { ZodError } from "zod";
import type { JunctionEventHub } from "../application/junctionEventHub";
import type { JunctionService } from "../application/junctionService";
import { ControllerConflictError } from "../domain/controller";
import { ManualOverrideConflictError } from "../domain/manual";
import { SafetyInvariantError } from "../domain/safety";
import { TelemetryValidationError } from "../domain/telemetry";
import {
  DuplicateJunctionError,
  JunctionNotFoundError,
  OptimisticLockError,
  UnsafeStateError,
} from "../persistence/junctionRepository";
import {
  auditHistoryQuerySchema,
  controllerActionSchema,
  createJunctionSchema,
  operatorCommandSchema,
  telemetryEventSchema,
} from "./schemas";

export interface AppDependencies {
  junctions: JunctionService;
  events: JunctionEventHub;
}

export function createApp(dependencies?: AppDependencies): Express {
  const app = express();

  app.use(express.json({ limit: "100kb" }));
  app.use(cors);

  app.get("/health", (_req, res) => {
    res.status(200).json({ status: "ok", service: "factoryflow-backend" });
  });

  if (dependencies !== undefined) {
    registerRoutes(app, dependencies);
  }

  app.use(notFound);
  app.use(errorHandler);

  return app;
}

function registerRoutes(app: Express, dependencies: AppDependencies): void {
  const { junctions, events } = dependencies;

  app.get(
    "/api/junctions",
    asyncHandler(async (_req, res) => {
      const items = await junctions.listJunctions();
      res.status(200).json({ items });
    }),
  );

  app.get(
    "/api/junctions/:id",
    asyncHandler(async (req, res) => {
      const snapshot = await junctions.getJunction(req.params.id);
      if (snapshot === null) {
        throw new JunctionNotFoundError(req.params.id);
      }
      res.status(200).json(snapshot);
    }),
  );

  app.get(
    "/api/junctions/:id/stream",
    asyncHandler(async (req, res) => {
      const snapshot = await junctions.getJunction(req.params.id);
      if (snapshot === null) {
        throw new JunctionNotFoundError(req.params.id);
      }

      req.socket.setTimeout(0);
      res.status(200);
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders();

      const unsubscribe = events.subscribe(req.params.id, res, snapshot);
      req.on("close", unsubscribe);
      res.on("close", unsubscribe);
    }),
  );

  app.get(
    "/api/junctions/:id/history",
    asyncHandler(async (req, res) => {
      const query = auditHistoryQuerySchema.parse(req.query);
      const history = await junctions.getHistory(req.params.id, query);
      res.status(200).json(history);
    }),
  );

  app.post(
    "/api/junctions/:id/commands",
    asyncHandler(async (req, res) => {
      const body = operatorCommandSchema.parse(req.body);
      const outcome = await junctions.handleOperatorCommand(req.params.id, body);
      res.status(202).json({
        accepted: outcome.accepted,
        junction_id: outcome.junction_id,
        mode: outcome.mode,
        transition_state: outcome.transition_state,
        target_corridor: outcome.target_corridor,
        manual_expires_at: outcome.manual_expires_at,
      });
    }),
  );

  app.post(
    "/api/junctions",
    asyncHandler(async (req, res) => {
      const body = createJunctionSchema.parse(req.body);
      const snapshot = await junctions.createJunction({
        ...body,
        location_description: body.location_description ?? null,
        initial_corridor: body.initial_corridor ?? null,
      });
      res.status(201).json(snapshot);
    }),
  );

  app.post(
    "/api/telemetry/events",
    asyncHandler(async (req, res) => {
      const event = telemetryEventSchema.parse(req.body);
      const result = await junctions.ingestTelemetry(event);
      res.status(200).json(result);
    }),
  );

  app.post(
    "/api/controller/ack",
    asyncHandler(async (req, res) => {
      const body = controllerActionSchema.parse(req.body);
      const result = await junctions.handleControllerAction(body.junction_id, {
        action: body.action,
        command_id: body.command_id ?? null,
        delay_ms: body.delay_ms,
        reason: body.reason ?? null,
      });
      res.status(200).json(result);
    }),
  );
}

const cors: RequestHandler = (req, res, next) => {
  res.setHeader(
    "Access-Control-Allow-Origin",
    process.env.FRONTEND_ORIGIN ?? "*",
  );
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  next();
};

function asyncHandler(
  handler: (req: Request, res: Response) => Promise<void>,
): RequestHandler {
  return (req, res, next) => {
    handler(req, res).catch(next);
  };
}

function notFound(req: Request, res: Response): void {
  res.status(404).json({
    error: "NOT_FOUND",
    message: `No route for ${req.method} ${req.path}`,
  });
}

function errorHandler(
  error: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (error instanceof ZodError) {
    res.status(400).json({
      error: "VALIDATION_ERROR",
      message: "Invalid request payload",
      issues: error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
        code: issue.code,
      })),
    });
    return;
  }

  if (error instanceof JunctionNotFoundError) {
    res.status(404).json({
      error: "JUNCTION_NOT_FOUND",
      message: error.message,
    });
    return;
  }

  if (error instanceof DuplicateJunctionError) {
    res.status(409).json({
      error: "JUNCTION_ALREADY_EXISTS",
      message: error.message,
    });
    return;
  }

  if (error instanceof ManualOverrideConflictError) {
    res.status(409).json({
      error: error.code,
      message: error.message,
    });
    return;
  }

  if (error instanceof ControllerConflictError) {
    res.status(409).json({
      error: error.code,
      message: error.message,
    });
    return;
  }

  if (
    error instanceof RangeError ||
    error instanceof TelemetryValidationError ||
    isBodyParserError(error)
  ) {
    res.status(400).json({
      error: "BAD_REQUEST",
      message: errorMessage(error),
    });
    return;
  }

  if (
    error instanceof SafetyInvariantError ||
    error instanceof OptimisticLockError ||
    error instanceof UnsafeStateError
  ) {
    res.status(409).json({
      error: "CONFLICT",
      message: errorMessage(error),
    });
    return;
  }

  console.error("Unhandled API error", error);
  res.status(500).json({
    error: "INTERNAL_ERROR",
    message: "Internal server error",
  });
}

function isBodyParserError(error: unknown): boolean {
  return (
    error instanceof SyntaxError &&
    "status" in error &&
    (error as { status?: number }).status === 400
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Invalid request";
}
