import type {
  ApiErrorPayload,
  AuditHistoryFilter,
  AuditHistoryResponse,
  ControllerActionRequest,
  ControllerActionResponse,
  CreateJunctionRequest,
  JunctionSnapshot,
  ListJunctionsResponse,
  OperatorCommandRequest,
  OperatorCommandResponse,
  TelemetryEventRequest,
  TelemetryIngestResponse,
} from "./types";

const DEFAULT_API_BASE_URL = "http://localhost:3001";

export function getApiBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_API_URL?.trim();
  if (!configured) {
    return DEFAULT_API_BASE_URL;
  }
  return configured.replace(/\/+$/, "");
}

export class ApiClientError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly issues?: ApiErrorPayload["issues"],
  ) {
    super(message);
    this.name = "ApiClientError";
  }
}

export interface ApiClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export function createApiClient(options: ApiClientOptions = {}) {
  const baseUrl = (options.baseUrl ?? getApiBaseUrl()).replace(/\/+$/, "");
  const fetchFn = options.fetchImpl ?? fetch;

  async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetchFn(`${baseUrl}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...init?.headers,
      },
    });

    if (!response.ok) {
      let payload: ApiErrorPayload | null = null;
      try {
        payload = (await response.json()) as ApiErrorPayload;
      } catch {
        payload = null;
      }

      throw new ApiClientError(
        response.status,
        payload?.error ?? "HTTP_ERROR",
        payload?.message ?? `Request failed with status ${response.status}`,
        payload?.issues,
      );
    }

    return (await response.json()) as T;
  }

  return {
    baseUrl,

    getHealth(): Promise<{ status: string; service: string }> {
      return requestJson<{ status: string; service: string }>("/health", {
        method: "GET",
      });
    },

    listJunctions(): Promise<ListJunctionsResponse> {
      return requestJson<ListJunctionsResponse>("/api/junctions", {
        method: "GET",
      });
    },

    getJunction(junctionId: string): Promise<JunctionSnapshot> {
      return requestJson<JunctionSnapshot>(
        `/api/junctions/${encodeURIComponent(junctionId)}`,
        { method: "GET" },
      );
    },

    createJunction(payload: CreateJunctionRequest): Promise<JunctionSnapshot> {
      return requestJson<JunctionSnapshot>("/api/junctions", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },

    ingestTelemetry(
      payload: TelemetryEventRequest,
    ): Promise<TelemetryIngestResponse> {
      return requestJson<TelemetryIngestResponse>("/api/telemetry/events", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },

    sendOperatorCommand(
      junctionId: string,
      payload: OperatorCommandRequest,
    ): Promise<OperatorCommandResponse> {
      return requestJson<OperatorCommandResponse>(
        `/api/junctions/${encodeURIComponent(junctionId)}/commands`,
        {
          method: "POST",
          body: JSON.stringify(payload),
        },
      );
    },

    sendControllerAction(
      payload: ControllerActionRequest,
    ): Promise<ControllerActionResponse> {
      return requestJson<ControllerActionResponse>("/api/controller/ack", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },

    getHistory(
      junctionId: string,
      filter: AuditHistoryFilter = {},
    ): Promise<AuditHistoryResponse> {
      const params = new URLSearchParams();
      if (filter.event_type) {
        params.set("event_type", filter.event_type);
      }
      if (filter.direction) {
        params.set("direction", filter.direction);
      }
      if (filter.mode) {
        params.set("mode", filter.mode);
      }
      if (filter.limit !== undefined) {
        params.set("limit", String(filter.limit));
      }
      if (filter.offset !== undefined) {
        params.set("offset", String(filter.offset));
      }

      const query = params.toString();
      const suffix = query ? `?${query}` : "";
      return requestJson<AuditHistoryResponse>(
        `/api/junctions/${encodeURIComponent(junctionId)}/history${suffix}`,
        { method: "GET" },
      );
    },

    getJunctionStreamUrl(junctionId: string): string {
      return `${baseUrl}/api/junctions/${encodeURIComponent(junctionId)}/stream`;
    },
  };
}

export const apiClient = createApiClient();
