import express, { type Express } from "express";

/**
 * Builds the Express transport layer. Business logic belongs in the domain
 * engine; this layer only wires HTTP routes to the application coordinator.
 */
export function createApp(): Express {
  const app = express();

  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.status(200).json({ status: "ok", service: "factoryflow-backend" });
  });

  return app;
}
