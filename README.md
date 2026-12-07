# FactoryFlow — Factory Floor Traffic & Bay Interlock System

A safety-first traffic controller for an industrial four-way intersection. It serializes
vehicle telemetry, arbitrates emergency and manual overrides, drives a simulated PLC, and
streams live state to an operator console.

- **Backend:** Node.js + TypeScript (strict) + Express + Zod + Prisma + SQLite (WAL)
- **Frontend:** Next.js 15 (App Router) + React 19 + plain CSS
- **Docs:** OpenAPI 3.0.3 (`docs/openapi.yaml`) + Postman collection (`docs/postman_collection.json`)

---

## Quick start

### Prerequisites

- Node.js 20+ (22 LTS recommended)
- npm 10+
- No external database required — SQLite is bundled through Prisma

### 1. Backend (port 3001)

```bash
cd factoryFlow/backend
npm install
cp .env.example .env          # Windows: copy .env.example .env
npx prisma migrate dev        # creates prisma/dev.db and generates the client
npm run dev                   # tsx watch; or: npm run build && npm start
```

The first startup seeds **Junction A** only if the `junctions` table is empty. All other
junctions are created through the UI or `POST /api/junctions`.

Environment (`.env`):

```dotenv
DATABASE_URL="file:./dev.db"
FRONTEND_ORIGIN="http://localhost:3000"
```

### 2. Frontend (port 3000)

```bash
cd fullStack/frontend
npm install
cp .env.example .env.local    # Windows: copy .env.example .env.local
npm run dev
```

Environment (`.env.local`):

```dotenv
NEXT_PUBLIC_API_URL=http://localhost:3001
```

Open <http://localhost:3000>.

### 3. Tests

```bash
cd fullStack/backend
npm test                      # Vitest: domain unit, repository, API, SSE, concurrency, recovery
npm run build                 # strict TypeScript build
```

Tests use `prisma/test.db`, created and deleted by `test/global-setup.ts`. They do not touch
`prisma/dev.db`.

### 4. API documentation

```bash
# Validate the OpenAPI file
npx @redocly/cli lint fullStack/docs/openapi.yaml

# Or import into Swagger Editor / Postman
#   fullStack/docs/openapi.yaml
#   fullStack/docs/postman_collection.json
```

Supported endpoints:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Liveness probe |
| `GET` | `/api/junctions` | List junctions with live summary |
| `POST` | `/api/junctions` | Create/configure a junction |
| `GET` | `/api/junctions/:id` | Full junction snapshot |
| `GET` | `/api/junctions/:id/stream` | SSE `state_snapshot` / `audit_event` stream |
| `GET` | `/api/junctions/:id/history` | Filterable, paginated audit log |
| `POST` | `/api/junctions/:id/commands` | Operator intent command |
| `POST` | `/api/telemetry/events` | Idempotent vehicle arrival/clearance |
| `POST` | `/api/controller/ack` | Simulated PLC action |

---

## Repository layout

```text
FactoryFlow/
├── fullStack/
│   ├── backend/
│   │   ├── prisma/                 # schema + migrations
│   │   ├── src/
│   │   │   ├── domain/             # pure TypeScript engine (no HTTP/DB imports)
│   │   │   ├── application/        # actor queue, timers, recovery, services, SSE hub
│   │   │   ├── persistence/        # Prisma repositories
│   │   │   ├── controller/         # ControllerPort interface
│   │   │   └── transport/          # Express routes, Zod schemas, error mapping
│   │   └── test/                   # Vitest unit + Supertest integration suites
│   ├── frontend/
│   │   └── src/
│   │       ├── app/                # Next.js App Router page + styles
│   │       ├── components/         # intersection, controls, audit log, junction form
│   │       ├── hooks/              # SSE subscription hook
│   │       └── lib/                # typed API client + shared types
│   ├── docs/
│   │   ├── openapi.yaml
│   │   └── postman_collection.json
│   └── README.md
```

---

## 1. Architecture & Concurrency Strategy

### Four-layer separation

1. **Transport** (`src/transport/`) — Express routes, Zod validation, CORS, HTTP error
   mapping, SSE endpoint. Contains no business logic and no `sleep()`.
2. **Framework-agnostic domain engine** (`src/domain/`) — pure TypeScript. Safety guards,
   interlock state machine, telemetry/sequence handling, deterministic scheduler, emergency
   preemption, manual arbitration. Takes a snapshot plus an injected `now`; never imports
   Express, Prisma, or the clock.
3. **Persistence** (`src/persistence/`) — Prisma repositories over SQLite with WAL and
   `busy_timeout = 5000`. A single `$transaction` writes the junction, queues, controller
   commands, telemetry IDs, sequence state, and audit entries together.
4. **Controller adapter** (`src/controller/` + `src/application/controllerService.ts`) —
   `ControllerPort` interface with a simulated PLC implementation. Every desired-signal
   change creates a `controller_commands` row (`PENDING`, `ack_deadline_at`), then
   `ACK`/`NACK`/`OFFLINE`/`DELAYED_ACK`/`RECOVER_ONLINE` drive it.

The **application layer** (`src/application/`) wires the layers together: per-junction
actor, non-blocking `TimerManager`, crash recovery, event hub, and orchestration services.

```mermaid
flowchart TB
    subgraph Client["Frontend Operator Console (Next.js + React)"]
        UI_View["Live Intersection View\n(Desired vs Actual, Queues, Mode)"]
        UI_Ctrl["Simulation & Override Panel\n(+ 1-Click Concurrent Stress Test)"]
        UI_Audit["Filterable Audit History"]
        UI_Junc["Junction Switcher & Creator"]
    end

    subgraph Transport["Transport Layer (Express + Zod + SSE)"]
        REST["REST Endpoints"]
        SSE["SSE Stream"]
    end

    subgraph App["Application & Concurrency Coordinator"]
        Actor["Per-Junction Serial Actor Queue"]
        Timers["Non-Blocking Deadline Timer Manager"]
        Recovery["Startup Crash Recovery Service"]
    end

    subgraph Domain["Domain Engine (Framework-Agnostic TypeScript)"]
        SM["Interlock State Machine"]
        Guards["Hard Safety Invariants"]
        Sched["Deterministic Phase Scheduler"]
        Telem["Telemetry & Sequence Handler"]
        Arb["Emergency & Manual Arbitrator"]
    end

    subgraph Persistence["Persistence Layer (Prisma + SQLite WAL)"]
        DB[("SQLite DB")]
    end

    subgraph Controller["Controller Adapter (PLC Simulation)"]
        PLC["Simulated Signal Controller"]
    end

    UI_Ctrl --> REST
    UI_Junc --> REST
    UI_Audit --> REST
    SSE --> UI_View
    SSE --> UI_Audit

    REST --> Actor
    Timers --> Actor
    Recovery --> Actor

    Actor --> Domain
    Domain --> Guards
    Guards --> SM
    Actor -->|Atomic transaction| DB
    Actor -->|Publish update| SSE
    Actor -->|Signal intent| PLC
    PLC -->|ACK / NACK / Timeout| Actor
```

### Concurrency strategy: per-junction actor queue

`JunctionCoordinator` / `JunctionActor` give every junction a FIFO promise chain:

```text
telemetry ─┐
command   ─┼─► [ junction-a queue ] ─► load snapshot ─► pure domain step
timer     ─┤                               ─► one $transaction ─► dispatch + emit
controller ┘
```

- Only one operation per junction executes at a time; different junctions run in parallel.
- A rejected task does not break the chain (each promise is settled before the next starts).
- The domain step is pure and receives the freshly loaded snapshot, so serialization happens
  *before* any `GREEN` decision is made.

**Why an in-memory actor instead of row/optimistic locking?**

- SQLite serializes writes anyway; optimistic retries under a 10-request burst would add
  contention and confusing retry storms without improving safety.
- The safety-critical section is the *decision*, not just the write. An actor guarantees the
  whole read → decide → persist → dispatch cycle is single-threaded per junction, so two
  millisecond-apart emergencies cannot both observe the same `GREEN` state.
- Repository writes still bump a `version` and use optimistic checks as a second line of
  defense (`OptimisticLockError` maps to `409`).
- Trade-off: the actor is process-local, so the design assumes a single backend instance
  (see [Known limitations](#7-known-limitations)).

### Timers

`TimerManager` stores an in-memory `timer_token` per timer plus the persisted deadline
(`transition_deadline_at`, `manual_expires_at`, `ack_deadline_at`). When a timer fires it
enqueues into the actor and is ignored if the token or expected transition/mode no longer
matches. No HTTP handler blocks or sleeps.

---

## 2. Scheduling & State Machine

### Interlock state machine

```text
IDLE ──start switch──► YELLOW_CLEARANCE (5000 ms)
                            │ deadline
                            ▼
                     ALL_RED_CLEARANCE (2000 ms)
                            │ deadline
                            ▼
                     AWAITING_GREEN_ACK ──ACK──► IDLE (new corridor GREEN)
```

Allowed transitions:

| From | To |
| --- | --- |
| `IDLE` | `IDLE`, `YELLOW_CLEARANCE`, `ALL_RED_CLEARANCE` |
| `YELLOW_CLEARANCE` | `YELLOW_CLEARANCE`, `ALL_RED_CLEARANCE` |
| `ALL_RED_CLEARANCE` | `ALL_RED_CLEARANCE`, `AWAITING_GREEN_ACK` |
| `AWAITING_GREEN_ACK` | `AWAITING_GREEN_ACK`, `IDLE` |

Forbidden and rejected by `validateTransition` + `assertSafetyInvariants`:

- `GREEN → GREEN` directly (including switching the active corridor while `IDLE`).
- Starting `YELLOW_CLEARANCE` from `ALL_RED` or without an active green corridor.
- Reaching `AWAITING_GREEN_ACK` before `ALL_RED_CLEARANCE` completes.
- Reaching `IDLE` with a target corridor or deadline still set.
- Any failure to reach a deadline (`PrematureTransitionError`).
- Conflicting desired/actual `GREEN` on both corridors.
- Fault modes with any desired signal other than `RED`.

### The four hard safety invariants

1. **No conflicting greens** — `NORTH_SOUTH` and `EAST_WEST` can never both be `GREEN`
   (checked for both desired and actual signals).
2. **Mandatory clearance** — a green change must pass `YELLOW (≥5000 ms)` →
   `ALL_RED (≥2000 ms)` → `GREEN`. Junction creation rejects `yellow_duration_ms < 5000`
   and `all_red_duration_ms < 2000`.
3. **No raw signal writes** — the commands schema is `.strict()`; payload keys such as
   `desired_ns_signal` are rejected with `400`. Only intent commands are accepted.
4. **Desired vs actual are separate** — the simulated PLC acknowledges changes; divergence
   on a green phase moves the junction to `FAIL_SAFE` with desired `ALL_RED`, and timeouts
   move it to `DEGRADED`.

### Deterministic scoring

For each corridor `C ∈ {NORTH_SOUTH, EAST_WEST}`:

```text
Score(C) = QueueSize(C) × 10
         + MaxPriorityWeight(C)
         + min(MaxWaitSeconds(C) × 1.5, 60)
         + SkippedCycles(C) × 25
```

| Term | Meaning |
| --- | --- |
| `QueueSize` | Vehicles waiting across both directions of the corridor, ×10 |
| `MaxPriorityWeight` | Highest vehicle weight in the corridor: `EMERGENCY 1000`, `TRUCK 30`, `FORKLIFT 20`, `EMPLOYEE_VEHICLE 10` |
| `MaxWaitSeconds` | Time since the oldest unserved arrival, ×1.5, capped at 60 points |
| `SkippedCycles` | Number of scheduling decisions the corridor lost while non-empty, ×25; reset when served |

**Starvation protection:**

- Hard override when `MaxWaitSeconds ≥ 45` or `SkippedCycles ≥ 3` (unless an emergency is
  active).
- The loser's skipped counter increments only if its queue is non-empty; the winner resets
  to `0`.

**Tie-breakers:** keep the currently green corridor; if all-red, prefer `NORTH_SOUTH`.

**Worked example**

- `NORTH_SOUTH`: 1 `EMPLOYEE_VEHICLE`, waiting 5 s, 0 skipped →
  `(1×10) + 10 + (5×1.5) + 0 = 27.5`
- `EAST_WEST`: 2 `TRUCK`s, waiting 20 s, 1 skipped →
  `(2×10) + 30 + (20×1.5) + 25 = 105.0`
- `EAST_WEST` wins and triggers `NS YELLOW (5 s) → ALL_RED (2 s) → EW GREEN`.

### Telemetry rules

- Duplicate `event_id` → `200` with `status: DUPLICATE_IGNORED`, no queue mutation.
- Sequence numbers are scoped per `(junction_id, vehicle_id)`; `seq <= last_seq` →
  `200` with `status: IGNORED_OUT_OF_ORDER` and an `IGNORED_STALE_SEQ` audit entry.
- `VEHICLE_CLEARED` clamps at `0` and logs `UNDERFLOW_PREVENTED`.
- `EMERGENCY` arrival triggers preemption immediately.

### Manual & emergency policy

- `MANUAL_GREEN_REQUEST` is rejected with `409` during a transition, during `EMERGENCY`,
  and in `DEGRADED`/`FAIL_SAFE`.
- Same corridor in manual+idle refreshes `manual_expires_at`; the opposite corridor triggers
  a full safe switch.
- Manual override expires after `manual_override_ttl_ms` (default `30 s`) and returns to
  `AUTOMATIC`, logging `MANUAL_OVERRIDE_EXPIRED`.
- `RETURN_TO_AUTOMATIC` ends manual mode early.
- Emergency preempts manual, updates `target_corridor` mid-clearance without skipping the
  remaining clearance, and returns to `AUTOMATIC` when all emergency vehicles clear.

---

## 3. Crash Recovery Protocol

### What survives a restart

All safety-relevant state is persisted:

- Junction configuration and `mode`
- `desired_*` / `actual_*` signals
- `transition_state`, `active_corridor`, `target_corridor`, `transition_deadline_at`
- `manual_corridor`, `manual_expires_at`, `emergency_corridor`
- Queue buckets (`queue_buckets`) and oldest-arrival timestamps
- Processed telemetry `event_id`s and per-vehicle `last_sequence_no`
- Controller commands and their status (`PENDING`, `ACKED`, `NACKED`, `TIMED_OUT`, `SUPERSEDED`)
- Append-only `audit_logs`

**Not persisted:** `timer_token`, the in-memory identity used by `TimerManager` to ignore
stale timer callbacks. After restart fresh tokens are issued from persisted deadlines.

### Basic startup recovery (implemented)

`CrashRecoveryService.run()` executes in `bootstrapBackend()` **before** the HTTP server
starts listening:

1. Load every junction.
2. Skip junctions that are `IDLE` with no `PENDING` command.
3. For each junction with `transition_state != IDLE` or a pending command:
   - Force `desired_ns_signal = RED`, `desired_ew_signal = RED`.
   - Set `mode = DEGRADED` and `transition_state = IDLE`.
   - Clear `target_corridor`, deadlines, manual and emergency corridors.
   - Mark the controller `OFFLINE` (physical state cannot be trusted after an outage).
   - Mark every `PENDING` command `TIMED_OUT`.
   - Append one `CRASH_RECOVERY` audit entry with the previous state in metadata.
4. Never grant `GREEN` during recovery.

Recovery forces the complete fault path: `RECOVER_ONLINE` → controller `ACK` confirming
`ALL_RED` → `RESET_DEGRADED`. An operator cannot skip straight to automatic scheduling.

**Full timer re-hydration (deferred):** re-arming partially elapsed clearance timers or
advancing an already-elapsed yellow to `ALL_RED` is future work. After a crash the system
chooses the safe path (`DEGRADED`, all-red, controller offline) instead of trying to resume
a partially elapsed timer.

---

## 4. Assumptions / Questions / Requirement Issues

The assessment PDF leaves the following points open. Each decision is implemented and
tested; all are documented below as explicit assumptions.

| # | Ambiguity / missing spec | Decision implemented |
| :-: | --- | --- |
| 1 | Telemetry payload omits `junction_id` and `direction`, but queues are per-direction and multi-junction is required. | Require both fields: `junction_id` (non-empty string) and `direction` (`NORTH \| SOUTH \| EAST \| WEST`). |
| 2 | Scope of `sequence_no` and "handle out-of-order safely" is unspecified. | Scope per `(junction_id, vehicle_id)`. Accept strictly increasing sequences; ignore `seq <= last_seq` without mutating queues and record `IGNORED_STALE_SEQ`. |
| 3 | `/api/controller/ack` payload is undefined. | `{ junction_id, action, command_id?, delay_ms?, reason? }` with actions `ACK \| NACK \| OFFLINE \| DELAYED_ACK \| RECOVER_ONLINE`. A persisted `auto_ack` flag (default `true`) auto-acknowledges; when `false`, commands stay `PENDING` until acknowledged or `ack_timeout_ms` expires. Only these five actions are supported. |
| 4 | PDF context mentions AGVs, but the enum lists only four vehicle types. | Use the strict enum `EMERGENCY \| TRUCK \| FORKLIFT \| EMPLOYEE_VEHICLE`; `AGV` is rejected with `400`. Open question for the product owner. |
| 5 | Manual override policy (conflicts, emergency during manual, expiry) is left open. | Reject conflicting manual requests mid-transition with `409`; emergency immediately preempts manual; manual expires after `manual_override_ttl_ms` (default `30 s`) via a non-blocking timer and returns to `AUTOMATIC`. |
| 6 | Whether commands arriving mid-transition are queued or rejected is unspecified. | Reject with `409 Conflict` so stale intents cannot execute later unexpectedly. Emergency arrivals update `target_corridor` without aborting clearance. |
| 7 | `DEGRADED` vs `FAIL_SAFE` triggers and exit criteria are unspecified. | `DEGRADED` = controller offline/timeout while signals are safely all-red; `FAIL_SAFE` = desired/actual divergence on a green phase (commands `ALL_RED`). Exit requires `RECOVER_ONLINE` → `ACK` of `ALL_RED` → `RESET_DEGRADED`; skipped steps return `409`. |
| 8 | Scope of dynamic junction configuration is unspecified. | Require `id` and `name`; allow `location_description`, `initial_corridor`, `ack_timeout_ms`, `manual_override_ttl_ms`, `auto_ack`. Enforce `yellow_duration_ms >= 5000` and `all_red_duration_ms >= 2000` (lower values → `400`). |
| 9 | PDF says do not hardcode Junction A, but evaluators expect immediate test data. | Seed Junction A only when the `junctions` table is empty. All UI and domain logic reads dynamically from `/api/junctions`. |
| 10 | PDF mentions paired `NORTH+SOUTH` / `EAST+WEST` signals while the UI shows individual N/S/E/W queues. | Signals are controlled per corridor (`NORTH_SOUTH`, `EAST_WEST`); queues are tracked per direction (`NORTH`, `SOUTH`, `EAST`, `WEST`). |
| 11 | Emergency behavior during `DEGRADED`/`FAIL_SAFE` is unspecified. | Stay in the safe mode; never grant `GREEN`; still count the emergency vehicle; write `EMERGENCY_BLOCKED_BY_FAULT`; serve it through normal emergency logic once recovered. |

---

## 5. Implementation Status & Next Steps

### Completed

- [x] Strict TypeScript backend with Express, Zod, Vitest, Supertest
- [x] Framework-agnostic domain types, constants, and safety guards
- [x] Prisma schema + SQLite migration, WAL + `busy_timeout`
- [x] Transactional repository and append-only audit store
- [x] Interlock state machine (`GREEN → YELLOW 5s → ALL_RED 2s → GREEN`)
- [x] Idempotent telemetry and per-vehicle sequence validation
- [x] Deterministic scheduler with starvation protection
- [x] Emergency preemption and manual override arbitration/expiry
- [x] Per-junction actor queue and non-blocking timer manager
- [x] Simulated PLC adapter with `ACK` / `NACK` / `OFFLINE` / `DELAYED_ACK` / `RECOVER_ONLINE`
- [x] `DEGRADED` / `FAIL_SAFE` handling and `RESET_DEGRADED` recovery
- [x] Basic startup crash recovery
- [x] REST endpoints with validation, 400/404/409 mapping, CORS
- [x] SSE stream with initial snapshot, live updates, 15 s heartbeat
- [x] Integration suite: concurrency burst, duplicate/out-of-order telemetry, restart persistence, fault recovery
- [x] Next.js operator console: live intersection, desired vs actual, queues, mode/controller badges, countdowns
- [x] Telemetry simulator, emergency triggers, manual/controller controls, 1-click concurrent stress test
- [x] Filterable audit history (event type / direction / mode) and dynamic junction creation/switching
- [x] OpenAPI 3.0.3 spec and Postman collection

### Partial / deferred

- **Full timer re-hydration:** deferred. Basic recovery intentionally forces
  `DEGRADED`/`ALL_RED`/controller `OFFLINE` rather than resuming a partially elapsed timer.
- **Automated frontend tests:** none; the UI is verified manually (build + browser checks).
- **MQTT telemetry adapter:** not implemented; HTTP telemetry is the supported transport.
- **PostgreSQL / Docker Compose:** not included; SQLite is the assessment target.

### Suggested next steps for production

1. Implement full timer re-hydration (persist/restore remaining clearance time and manual expiry).
2. Replace the in-memory actor with a distributed lock/queue (Redis, Postgres advisory
   locks) before running multiple backend replicas.
3. Add authentication/authorization and per-operator audit attribution.
4. Add frontend component/E2E tests (React Testing Library / Playwright).
5. Add structured logging, metrics, and alerting for controller faults and recovery events.
6. Add audit retention/archival and SSE `Last-Event-ID` replay.

---

## 7. Known Limitations

- **Single backend instance only.** The per-junction actor and timers are process-local.
  Running multiple replicas would require a distributed lock; SQLite is also a single-file
  database. This is intentional for the assessment scope.
- **Full timer re-hydration is deferred.** After a crash, an interrupted junction is safely degraded and must
  be recovered through `RECOVER_ONLINE` → `ACK` → `RESET_DEGRADED`; remaining clearance time
  is not resumed.
- **Simulated controller only.** No real PLC/Modbus/MQTT integration. `auto_ack` is a
  simulation convenience.
- **No authentication or role-based access control.** All endpoints are open; CORS defaults
  to `*` unless `FRONTEND_ORIGIN` is set.
- **No SSE replay.** Reconnecting clients receive a fresh `state_snapshot` but missed
  `audit_event` frames are not replayed. The audit table remains the source of truth.
- **Unbounded audit growth.** `audit_logs` is append-only with no retention/archival job.
- **No automated frontend tests.** Frontend correctness is verified by `npm run build` and
  manual browser checks.
- **Timer resolution is best-effort.** Deadlines are persisted and stale tokens ignored, but
  a heavily loaded event loop can delay a timer callback by a few milliseconds.
- **SQLite write throughput.** WAL + per-junction serialization handles the assessment burst
  tests comfortably, but it is not a high-availability database.

---

*Assessment submission for the Factory Floor Traffic & Bay Interlock System.*

