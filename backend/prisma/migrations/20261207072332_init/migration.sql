-- CreateTable
CREATE TABLE "junctions" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "location_description" TEXT,
    "mode" TEXT NOT NULL,
    "desired_ns_signal" TEXT NOT NULL,
    "desired_ew_signal" TEXT NOT NULL,
    "actual_ns_signal" TEXT NOT NULL,
    "actual_ew_signal" TEXT NOT NULL,
    "transition_state" TEXT NOT NULL,
    "active_corridor" TEXT,
    "target_corridor" TEXT,
    "transition_deadline_at" DATETIME,
    "manual_corridor" TEXT,
    "manual_expires_at" DATETIME,
    "emergency_corridor" TEXT,
    "controller_status" TEXT NOT NULL,
    "auto_ack" BOOLEAN NOT NULL DEFAULT true,
    "ns_skipped_cycles" INTEGER NOT NULL DEFAULT 0,
    "ew_skipped_cycles" INTEGER NOT NULL DEFAULT 0,
    "yellow_duration_ms" INTEGER NOT NULL DEFAULT 5000,
    "all_red_duration_ms" INTEGER NOT NULL DEFAULT 2000,
    "ack_timeout_ms" INTEGER NOT NULL DEFAULT 3000,
    "manual_override_ttl_ms" INTEGER NOT NULL DEFAULT 30000,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "queue_buckets" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "junction_id" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "vehicle_type" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "oldest_arrival_at" DATETIME,
    "last_served_at" DATETIME,
    CONSTRAINT "queue_buckets_junction_id_fkey" FOREIGN KEY ("junction_id") REFERENCES "junctions" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "telemetry_events" (
    "event_id" TEXT NOT NULL PRIMARY KEY,
    "junction_id" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "vehicle_id" TEXT NOT NULL,
    "vehicle_type" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "sequence_no" INTEGER NOT NULL,
    "event_timestamp" DATETIME NOT NULL,
    "status" TEXT NOT NULL,
    "received_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "telemetry_events_junction_id_fkey" FOREIGN KEY ("junction_id") REFERENCES "junctions" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "vehicle_sequence_state" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "junction_id" TEXT NOT NULL,
    "vehicle_id" TEXT NOT NULL,
    "last_sequence_no" INTEGER NOT NULL,
    "is_in_queue" BOOLEAN NOT NULL DEFAULT false,
    "current_direction" TEXT,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "vehicle_sequence_state_junction_id_fkey" FOREIGN KEY ("junction_id") REFERENCES "junctions" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "controller_commands" (
    "command_id" TEXT NOT NULL PRIMARY KEY,
    "junction_id" TEXT NOT NULL,
    "desired_ns_signal" TEXT NOT NULL,
    "desired_ew_signal" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "issued_at" DATETIME NOT NULL,
    "ack_deadline_at" DATETIME NOT NULL,
    "responded_at" DATETIME,
    "response_detail" TEXT,
    CONSTRAINT "controller_commands_junction_id_fkey" FOREIGN KEY ("junction_id") REFERENCES "junctions" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "junction_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "direction" TEXT,
    "mode" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "metadata_json" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "audit_logs_junction_id_fkey" FOREIGN KEY ("junction_id") REFERENCES "junctions" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "junctions_name_key" ON "junctions"("name");

-- CreateIndex
CREATE INDEX "queue_buckets_junction_id_idx" ON "queue_buckets"("junction_id");

-- CreateIndex
CREATE UNIQUE INDEX "queue_buckets_junction_id_direction_vehicle_type_key" ON "queue_buckets"("junction_id", "direction", "vehicle_type");

-- CreateIndex
CREATE INDEX "telemetry_events_junction_id_vehicle_id_sequence_no_idx" ON "telemetry_events"("junction_id", "vehicle_id", "sequence_no");

-- CreateIndex
CREATE UNIQUE INDEX "vehicle_sequence_state_junction_id_vehicle_id_key" ON "vehicle_sequence_state"("junction_id", "vehicle_id");

-- CreateIndex
CREATE INDEX "controller_commands_junction_id_status_idx" ON "controller_commands"("junction_id", "status");

-- CreateIndex
CREATE INDEX "audit_logs_junction_id_event_type_direction_mode_created_at_idx" ON "audit_logs"("junction_id", "event_type", "direction", "mode", "created_at");
