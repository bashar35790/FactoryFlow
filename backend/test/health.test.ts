import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/transport/app";

describe("GET /health", () => {
  it("returns 200 with an ok status", async () => {
    const response = await request(createApp()).get("/health");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      status: "ok",
      service: "factoryflow-backend",
    });
  });
});
