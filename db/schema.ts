import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

/**
 * A.I.O.N. data contract — Fase 01 (Blueprint 1.0, cap. 20.6.2 / F01-02).
 *
 * Normative conventions:
 * - IDs are server-generated UUIDs (except opaque external ids).
 * - Timestamps are timestamptz in UTC, produced by the database.
 * - Every domain table carries user_id; no query may run unscoped.
 * - Money is bigint micro-USD (1 USD = 1_000_000). Never a float.
 * - JSONB only for variable, versioned content; critical state, money,
 *   keys and relations are typed columns.
 * - Tables referenced by composite FKs expose UNIQUE(user_id, id).
 * - Audit and cost records are append-only (no indiscriminate CASCADE).
 */

const id = () => uuid("id").primaryKey().defaultRandom();
const userId = () => uuid("user_id").notNull();
const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();
const version = () => integer("version").notNull().default(1);
const money = (name: string) => bigint(name, { mode: "number" }).notNull();

// ---------------------------------------------------------------------------
// Identity & access
// ---------------------------------------------------------------------------

export const users = pgTable(
  "users",
  {
    id: id(),
    googleIssuer: text("google_issuer").notNull(),
    googleSub: text("google_sub").notNull(),
    email: text("email"),
    displayName: text("display_name").notNull(),
    status: varchar("status", { length: 16 }).$type<"ACTIVE" | "DISABLED">().notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("users_issuer_sub_unique").on(t.googleIssuer, t.googleSub)],
);

export const sessions = pgTable(
  "sessions",
  {
    id: id(),
    userId: userId(),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    reauthenticatedAt: timestamp("reauthenticated_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("sessions_token_hash_unique").on(t.tokenHash),
    index("sessions_user_expires_idx").on(t.userId, t.expiresAt),
    foreignKey({ columns: [t.userId], foreignColumns: [users.id] }),
  ],
);

/** OIDC login flows: single-use state, hashed; PKCE verifier encrypted at rest. */
export const authFlows = pgTable("auth_flows", {
  id: id(),
  stateHash: text("state_hash").notNull(),
  nonceHash: text("nonce_hash").notNull(),
  pkceVerifierEncrypted: text("pkce_verifier_encrypted").notNull(),
  returnPath: text("return_path").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("auth_flows_state_hash_unique").on(t.stateHash)]);

export const userSettings = pgTable(
  "user_settings",
  {
    userId: uuid("user_id").primaryKey(),
    preferredName: text("preferred_name").notNull(),
    timezone: text("timezone").notNull(),
    locale: text("locale").notNull(),
    notificationPreferences: jsonb("notification_preferences").notNull().default({}),
    runnerEnabled: boolean("runner_enabled").notNull().default(false),
    version: version(),
    updatedAt: updatedAt(),
  },
  (t) => [foreignKey({ columns: [t.userId], foreignColumns: [users.id] })],
);

/** In-app notifications (Fases 08/09). Web Push is a separate, still
 *  ungated transport; this table is the in-app channel the proactivity
 *  guard delivers into. dedupe_key is unique per user: the same breach
 *  in the same window can only ever create one notification. */
export const notifications = pgTable(
  "notifications",
  {
    id: id(),
    userId: userId(),
    kind: varchar("kind", { length: 24 })
      .$type<"BRIEFING" | "ALERT" | "SUGGESTION" | "MISSION_PROPOSAL">()
      .notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    title: text("title").notNull(),
    body: text("body"),
    critical: boolean("critical").notNull().default(false),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("notifications_user_dedupe_unique").on(t.userId, t.dedupeKey),
    foreignKey({ columns: [t.userId], foreignColumns: [users.id] }),
  ],
);

/** Kill switch. dispatch_enabled defaults to FALSE in a new environment. */
export const systemControls = pgTable(
  "system_controls",
  {
    userId: uuid("user_id").primaryKey(),
    dispatchEnabled: boolean("dispatch_enabled").notNull().default(false),
    controlEpoch: integer("control_epoch").notNull().default(0),
    reason: text("reason"),
    changedBy: text("changed_by").notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [foreignKey({ columns: [t.userId], foreignColumns: [users.id] })],
);

/** Client idempotency for mutations (cap. 20.6.2 complement). */
export const apiIdempotency = pgTable(
  "api_idempotency",
  {
    userId: userId(),
    routeKey: text("route_key").notNull(),
    requestId: text("request_id").notNull(),
    payloadHash: text("payload_hash").notNull(),
    responseRef: text("response_ref"),
    status: varchar("status", { length: 16 }).notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.routeKey, t.requestId] }),
    foreignKey({ columns: [t.userId], foreignColumns: [users.id] }),
  ],
);

// ---------------------------------------------------------------------------
// Conversations & messages
// ---------------------------------------------------------------------------

export const conversations = pgTable(
  "conversations",
  {
    id: id(),
    userId: userId(),
    kind: varchar("kind", { length: 16 }).$type<"MAIN">().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    eventSeq: integer("event_seq").notNull().default(0),
    version: version(),
  },
  (t) => [
    uniqueIndex("conversations_one_main_per_user")
      .on(t.userId)
      .where(sql`kind = 'MAIN'`),
    uniqueIndex("conversations_user_id_unique").on(t.userId, t.id),
    foreignKey({ columns: [t.userId], foreignColumns: [users.id] }),
  ],
);

export const messages = pgTable(
  "messages",
  {
    id: id(),
    userId: userId(),
    conversationId: uuid("conversation_id").notNull(),
    clientMessageId: text("client_message_id"),
    role: varchar("role", { length: 16 })
      .$type<"USER" | "ASSISTANT" | "SYSTEM_EVENT">()
      .notNull(),
    contentRef: text("content_ref"),
    contentText: text("content_text"),
    projectId: uuid("project_id"),
    replyToId: uuid("reply_to_id"),
    revisionOfId: uuid("revision_of_id"),
    generationId: text("generation_id"),
    status: varchar("status", { length: 16 })
      .$type<"RECEIVED" | "QUEUED" | "STREAMING" | "COMPLETE" | "PARTIAL" | "ERROR">()
      .notNull(),
    seq: integer("seq").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    uniqueIndex("messages_user_id_unique").on(t.userId, t.id),
    uniqueIndex("messages_conversation_seq_unique").on(t.conversationId, t.seq),
    uniqueIndex("messages_user_client_id_unique").on(t.userId, t.clientMessageId),
    foreignKey({
      columns: [t.userId, t.conversationId],
      foreignColumns: [conversations.userId, conversations.id],
    }),
  ],
);

export const conversationEvents = pgTable(
  "conversation_events",
  {
    id: id(),
    userId: userId(),
    conversationId: uuid("conversation_id").notNull(),
    eventSeq: integer("event_seq").notNull(),
    eventType: text("event_type").notNull(),
    entityId: uuid("entity_id").notNull(),
    entityVersion: integer("entity_version").notNull(),
    payloadRef: text("payload_ref"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("conversation_events_cursor_unique").on(t.conversationId, t.eventSeq),
    foreignKey({
      columns: [t.userId, t.conversationId],
      foreignColumns: [conversations.userId, conversations.id],
    }),
  ],
);

export const messageSegments = pgTable(
  "message_segments",
  {
    id: id(),
    userId: userId(),
    messageId: uuid("message_id").notNull(),
    segmentNo: integer("segment_no").notNull(),
    contentRef: text("content_ref"),
    contentText: text("content_text"),
    sha256: text("sha256").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("message_segments_unique").on(t.messageId, t.segmentNo),
    foreignKey({
      columns: [t.userId, t.messageId],
      foreignColumns: [messages.userId, messages.id],
    }),
  ],
);

// ---------------------------------------------------------------------------
// Projects, memory, goals, commitments
// ---------------------------------------------------------------------------

export const projects = pgTable(
  "projects",
  {
    id: id(),
    userId: userId(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    status: varchar("status", { length: 16 }).$type<"ACTIVE" | "ARCHIVED">().notNull(),
    /** Workspace mode (Fase 08): PERSONAL projects are never shareable. */
    mode: varchar("mode", { length: 16 })
      .$type<"BUSINESS" | "CREATIVE" | "CODE" | "PERSONAL">()
      .notNull()
      .default("PERSONAL"),
    description: text("description"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    uniqueIndex("projects_user_slug_unique").on(t.userId, t.slug),
    uniqueIndex("projects_user_id_unique").on(t.userId, t.id),
    foreignKey({ columns: [t.userId], foreignColumns: [users.id] }),
  ],
);

/** Project sharing (Fase 08). A share grants read access to one project
 *  for one other user. PERSONAL projects can never appear here: the
 *  service refuses them and the mode check is repeated on every read. */
export const projectShares = pgTable(
  "project_shares",
  {
    id: id(),
    userId: userId(),
    projectId: uuid("project_id").notNull(),
    granteeUserId: uuid("grantee_user_id").notNull(),
    role: varchar("role", { length: 16 }).$type<"VIEWER">().notNull().default("VIEWER"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("project_shares_unique").on(t.projectId, t.granteeUserId),
    uniqueIndex("project_shares_user_id_unique").on(t.userId, t.id),
    foreignKey({
      columns: [t.userId, t.projectId],
      foreignColumns: [projects.userId, projects.id],
    }),
    foreignKey({ columns: [t.granteeUserId], foreignColumns: [users.id] }),
  ],
);

export const projectContextLinks = pgTable(
  "project_context_links",
  {
    id: id(),
    userId: userId(),
    projectId: uuid("project_id").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: uuid("entity_id").notNull(),
    relation: text("relation").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("project_context_links_unique").on(
      t.projectId,
      t.entityType,
      t.entityId,
      t.relation,
    ),
    foreignKey({
      columns: [t.userId, t.projectId],
      foreignColumns: [projects.userId, projects.id],
    }),
  ],
);

export const memories = pgTable(
  "memories",
  {
    id: id(),
    userId: userId(),
    projectId: uuid("project_id"),
    category: varchar("category", { length: 16 })
      .$type<"PERSONAL" | "WORK" | "EXPERIENCE">()
      .notNull(),
    type: varchar("type", { length: 16 })
      .$type<
        | "PREFERENCE"
        | "FACT"
        | "DECISION"
        | "RESTRICTION"
        | "COMMITMENT"
        | "EXPERIENCE"
        | "HYPOTHESIS"
        | "PROCEDURE"
      >()
      .notNull(),
    status: varchar("status", { length: 16 })
      .$type<"CANDIDATE" | "ACTIVE" | "SUPERSEDED" | "DELETED">()
      .notNull(),
    canonicalKey: text("canonical_key"),
    content: text("content").notNull(),
    sourceKind: text("source_kind").notNull(),
    sourceRef: text("source_ref"),
    confidence: integer("confidence"),
    sensitivity: varchar("sensitivity", { length: 16 }).notNull(),
    validFrom: timestamp("valid_from", { withTimezone: true }).notNull(),
    validUntil: timestamp("valid_until", { withTimezone: true }),
    lastConfirmedAt: timestamp("last_confirmed_at", { withTimezone: true }),
    supersedesId: uuid("supersedes_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [
    uniqueIndex("memories_user_id_unique").on(t.userId, t.id),
    index("memories_user_status_idx").on(t.userId, t.status),
    foreignKey({ columns: [t.userId], foreignColumns: [users.id] }),
  ],
);

export const memorySources = pgTable(
  "memory_sources",
  {
    id: id(),
    userId: userId(),
    memoryId: uuid("memory_id").notNull(),
    sourceType: text("source_type").notNull(),
    sourceId: text("source_id").notNull(),
    sourceVersion: text("source_version"),
    excerptRef: text("excerpt_ref"),
    createdAt: createdAt(),
  },
  (t) => [
    index("memory_sources_memory_idx").on(t.memoryId),
    index("memory_sources_source_idx").on(t.sourceType, t.sourceId),
    foreignKey({
      columns: [t.userId, t.memoryId],
      foreignColumns: [memories.userId, memories.id],
    }),
  ],
);

export const contextSummaries = pgTable("context_summaries", {
  id: id(),
  userId: userId(),
  conversationId: uuid("conversation_id").notNull(),
  projectId: uuid("project_id"),
  sourceSeqStart: integer("source_seq_start").notNull(),
  sourceSeqEnd: integer("source_seq_end").notNull(),
  content: text("content").notNull(),
  sourceManifest: jsonb("source_manifest").notNull(),
  valid: boolean("valid").notNull().default(true),
  createdAt: createdAt(),
});

export const goals = pgTable("goals", {
  id: id(),
  userId: userId(),
  projectId: uuid("project_id"),
  title: text("title").notNull(),
  description: text("description"),
  status: varchar("status", { length: 16 }).notNull(),
  targetAt: timestamp("target_at", { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  version: version(),
});

export const commitments = pgTable("commitments", {
  id: id(),
  userId: userId(),
  projectId: uuid("project_id"),
  taskId: uuid("task_id"),
  sourceMessageId: uuid("source_message_id"),
  ownerType: varchar("owner_type", { length: 16 })
    .$type<"USER" | "AION" | "THIRD_PARTY">()
    .notNull(),
  title: text("title").notNull(),
  dueAt: timestamp("due_at", { withTimezone: true }),
  status: varchar("status", { length: 16 })
    .$type<"OPEN" | "WAITING" | "DELIVERED" | "CANCELLED">()
    .notNull(),
  waitingReason: text("waiting_reason"),
  evidenceRef: text("evidence_ref"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  version: version(),
});

// ---------------------------------------------------------------------------
// Tasks, plans, steps, operations
// ---------------------------------------------------------------------------

export const tasks = pgTable(
  "tasks",
  {
    id: id(),
    userId: userId(),
    conversationId: uuid("conversation_id"),
    projectId: uuid("project_id"),
    parentTaskId: uuid("parent_task_id"),
    rootTaskId: uuid("root_task_id"),
    kind: varchar("kind", { length: 24 })
      .$type<"CHAT" | "MISSION" | "ROUTINE_OCCURRENCE" | "MAINTENANCE">()
      .notNull(),
    title: text("title").notNull(),
    objective: text("objective").notNull(),
    acceptance: jsonb("acceptance").notNull(),
    authorizedScope: jsonb("authorized_scope"),
    status: varchar("status", { length: 24 }).notNull(),
    reasonCode: text("reason_code"),
    consequence: text("consequence"),
    priority: integer("priority").notNull().default(3),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }),
    availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
    nextWakeAt: timestamp("next_wake_at", { withTimezone: true }),
    eligibleWaitSince: timestamp("eligible_wait_since", { withTimezone: true }),
    lastServedAt: timestamp("last_served_at", { withTimezone: true }),
    activePlanVersion: integer("active_plan_version"),
    cancelRequestedAt: timestamp("cancel_requested_at", { withTimezone: true }),
    pauseRequestedAt: timestamp("pause_requested_at", { withTimezone: true }),
    leaseOwner: text("lease_owner"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    fence: integer("fence").notNull().default(0),
    resultVersion: integer("result_version"),
    resultRef: text("result_ref"),
    sourceMessageId: uuid("source_message_id"),
    requestHash: text("request_hash"),
    version: version(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("tasks_queue_idx").on(t.status, t.availableAt, t.priority, t.deadlineAt, t.createdAt),
    index("tasks_user_updated_idx").on(t.userId, t.updatedAt),
    uniqueIndex("tasks_user_id_unique").on(t.userId, t.id),
    foreignKey({ columns: [t.userId], foreignColumns: [users.id] }),
  ],
);

export const planVersions = pgTable(
  "plan_versions",
  {
    id: id(),
    userId: userId(),
    taskId: uuid("task_id").notNull(),
    versionNo: integer("version_no").notNull(),
    previousVersionId: uuid("previous_version_id"),
    objective: text("objective").notNull(),
    expectedResult: text("expected_result").notNull(),
    criteria: jsonb("criteria").notNull(),
    dependencies: jsonb("dependencies").notNull(),
    constraints: jsonb("constraints").notNull(),
    hypotheses: jsonb("hypotheses").notNull(),
    strategy: text("strategy").notNull(),
    alternatives: jsonb("alternatives").notNull(),
    plannedSteps: jsonb("planned_steps"),
    schemaVersion: integer("schema_version"),
    estimatedCostMicrousd: money("estimated_cost_microusd"),
    reviewCondition: text("review_condition").notNull(),
    reason: text("reason").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("plan_versions_task_version_unique").on(t.taskId, t.versionNo),
    foreignKey({
      columns: [t.userId, t.taskId],
      foreignColumns: [tasks.userId, tasks.id],
    }),
  ],
);

export const steps = pgTable(
  "steps",
  {
    id: id(),
    userId: userId(),
    taskId: uuid("task_id").notNull(),
    planVersionId: uuid("plan_version_id").notNull(),
    stepKey: text("step_key").notNull(),
    kind: varchar("kind", { length: 16 })
      .$type<"COGNITIVE" | "DETERMINISTIC" | "TOOL" | "VERIFY">()
      .notNull(),
    status: varchar("status", { length: 16 })
      .$type<
        | "READY"
        | "RUNNING"
        | "WAITING"
        | "RECONCILING"
        | "DONE"
        | "FAILED"
        | "CANCELLED"
        | "SUPERSEDED"
      >()
      .notNull(),
    inputRef: text("input_ref"),
    outputRef: text("output_ref"),
    operationId: uuid("operation_id"),
    attemptCount: integer("attempt_count").notNull().default(0),
    checkpointRef: text("checkpoint_ref"),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }),
    availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
    leaseOwner: text("lease_owner"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    fence: integer("fence").notNull().default(0),
    version: version(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("steps_task_key_unique").on(t.taskId, t.stepKey),
    uniqueIndex("steps_user_id_unique").on(t.userId, t.id),
    foreignKey({
      columns: [t.userId, t.taskId],
      foreignColumns: [tasks.userId, tasks.id],
    }),
  ],
);

export const stepDependencies = pgTable(
  "step_dependencies",
  {
    userId: userId(),
    taskId: uuid("task_id").notNull(),
    stepId: uuid("step_id").notNull(),
    dependsOnStepId: uuid("depends_on_step_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.stepId, t.dependsOnStepId] }),
    foreignKey({
      columns: [t.userId, t.stepId],
      foreignColumns: [steps.userId, steps.id],
    }),
    foreignKey({
      columns: [t.userId, t.dependsOnStepId],
      foreignColumns: [steps.userId, steps.id],
    }),
  ],
);

export const taskEvents = pgTable(
  "task_events",
  {
    id: id(),
    userId: userId(),
    taskId: uuid("task_id").notNull(),
    eventSeq: integer("event_seq").notNull(),
    eventType: text("event_type").notNull(),
    fromStatus: text("from_status"),
    toStatus: text("to_status"),
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id"),
    reasonCode: text("reason_code").notNull(),
    evidenceRef: text("evidence_ref"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("task_events_task_seq_unique").on(t.taskId, t.eventSeq),
    foreignKey({
      columns: [t.userId, t.taskId],
      foreignColumns: [tasks.userId, tasks.id],
    }),
  ],
);

export const checkpoints = pgTable(
  "checkpoints",
  {
    id: id(),
    userId: userId(),
    taskId: uuid("task_id").notNull(),
    stepId: uuid("step_id").notNull(),
    planVersionId: uuid("plan_version_id").notNull(),
    fence: integer("fence").notNull(),
    checkpointNo: integer("checkpoint_no").notNull(),
    manifestRef: text("manifest_ref").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("checkpoints_step_no_unique").on(t.stepId, t.checkpointNo),
    foreignKey({
      columns: [t.userId, t.taskId],
      foreignColumns: [tasks.userId, tasks.id],
    }),
  ],
);

export const operations = pgTable(
  "operations",
  {
    id: id(),
    userId: userId(),
    taskId: uuid("task_id").notNull(),
    stepId: uuid("step_id").notNull(),
    toolId: text("tool_id").notNull(),
    toolVersion: integer("tool_version").notNull(),
    paramsHash: text("params_hash").notNull(),
    risk: varchar("risk", { length: 24 }).notNull(),
    status: varchar("status", { length: 16 })
      .$type<
        | "PREPARED"
        | "DISPATCHING"
        | "CONFIRMED"
        | "NOT_EXECUTED"
        | "UNCERTAIN"
        | "RECONCILED"
        | "FAILED"
      >()
      .notNull(),
    correlationKey: text("correlation_key").notNull(),
    providerRef: text("provider_ref"),
    approvalId: uuid("approval_id"),
    version: version(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("operations_user_correlation_unique").on(t.userId, t.correlationKey),
    uniqueIndex("operations_user_id_unique").on(t.userId, t.id),
    foreignKey({
      columns: [t.userId, t.taskId],
      foreignColumns: [tasks.userId, tasks.id],
    }),
  ],
);

export const operationAttempts = pgTable(
  "operation_attempts",
  {
    id: id(),
    userId: userId(),
    operationId: uuid("operation_id").notNull(),
    attemptNo: integer("attempt_no").notNull(),
    reservationId: uuid("reservation_id"),
    status: varchar("status", { length: 16 })
      .$type<"RESERVED" | "DISPATCHING" | "CONFIRMED" | "NOT_EXECUTED" | "UNCERTAIN" | "FAILED">()
      .notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    dispatchStartedAt: timestamp("dispatch_started_at", { withTimezone: true }),
    dispatchAuthorizedEpoch: integer("dispatch_authorized_epoch"),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    errorCode: text("error_code"),
    providerRef: text("provider_ref"),
    usageRef: text("usage_ref"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("operation_attempts_unique").on(t.operationId, t.attemptNo),
    foreignKey({
      columns: [t.userId, t.operationId],
      foreignColumns: [operations.userId, operations.id],
    }),
  ],
);

export const toolRuns = pgTable("tool_runs", {
  id: id(),
  userId: userId(),
  operationId: uuid("operation_id").notNull(),
  attemptId: uuid("attempt_id").notNull(),
  inputRedactedRef: text("input_redacted_ref"),
  resultRef: text("result_ref"),
  status: varchar("status", { length: 16 }).notNull(),
  evidenceRef: text("evidence_ref"),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
}, (t) => [uniqueIndex("tool_runs_attempt_unique").on(t.attemptId)]);

export const reconciliationReceipts = pgTable("reconciliation_receipts", {
  id: id(),
  userId: userId(),
  operationId: uuid("operation_id").notNull(),
  method: text("method").notNull(),
  observedStatus: text("observed_status").notNull(),
  evidenceRef: text("evidence_ref").notNull(),
  observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
});

export const outbox = pgTable(
  "outbox",
  {
    id: id(),
    userId: userId(),
    eventType: text("event_type").notNull(),
    aggregateId: uuid("aggregate_id").notNull(),
    eventKey: text("event_key").notNull(),
    payload: jsonb("payload").notNull(),
    availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
    claimedUntil: timestamp("claimed_until", { withTimezone: true }),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    deliveryCount: integer("delivery_count").notNull().default(0),
    lastError: text("last_error"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("outbox_event_key_unique").on(t.eventKey),
    index("outbox_unpublished_idx").on(t.publishedAt, t.availableAt),
  ],
);

export const inboxReceipts = pgTable(
  "inbox_receipts",
  {
    id: id(),
    userId: userId(),
    eventKey: text("event_key").notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true }).notNull(),
    resultRef: text("result_ref"),
  },
  (t) => [uniqueIndex("inbox_receipts_event_key_unique").on(t.eventKey)],
);

export const executionLocks = pgTable("execution_locks", {
  lockName: text("lock_name").primaryKey(),
  owner: text("owner"),
  fence: integer("fence").notNull().default(0),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  updatedAt: updatedAt(),
});

// ---------------------------------------------------------------------------
// Approvals & routines
// ---------------------------------------------------------------------------

export const approvals = pgTable(
  "approvals",
  {
    id: id(),
    userId: userId(),
    operationId: uuid("operation_id"),
    taskId: uuid("task_id").notNull(),
    action: text("action").notNull(),
    resource: text("resource").notNull(),
    paramsHash: text("params_hash").notNull(),
    maxCostMicrousd: money("max_cost_microusd"),
    maxDispatches: integer("max_dispatches").notNull().default(1),
    consumedDispatches: integer("consumed_dispatches").notNull().default(0),
    consumedCostMicrousd: money("consumed_cost_microusd"),
    nonceHash: text("nonce_hash").notNull(),
    status: varchar("status", { length: 16 })
      .$type<"PENDING" | "APPROVED" | "DENIED" | "EXPIRED" | "CONSUMED" | "REVOKED">()
      .notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    decidedBy: text("decided_by"),
    version: version(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("approvals_nonce_hash_unique").on(t.nonceHash),
    foreignKey({
      columns: [t.userId, t.taskId],
      foreignColumns: [tasks.userId, tasks.id],
    }),
  ],
);

export const approvalDispatches = pgTable(
  "approval_dispatches",
  {
    approvalId: uuid("approval_id").notNull(),
    operationId: uuid("operation_id").notNull(),
    attemptNo: integer("attempt_no").notNull(),
    authorizedCostMicrousd: money("authorized_cost_microusd"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.operationId, t.attemptNo] }),
    foreignKey({ columns: [t.approvalId], foreignColumns: [approvals.id] }),
  ],
);

export const routines = pgTable("routines", {
  id: id(),
  userId: userId(),
  projectId: uuid("project_id"),
  name: text("name").notNull(),
  spec: jsonb("spec").notNull(),
  timezone: text("timezone").notNull(),
  scheduleVersion: integer("schedule_version").notNull().default(1),
  enabled: boolean("enabled").notNull().default(false),
  nextDueAt: timestamp("next_due_at", { withTimezone: true }),
  latePolicy: varchar("late_policy", { length: 24 })
    .$type<"SKIP" | "COALESCE" | "CATCH_UP_BOUNDED">()
    .notNull(),
  maxLatenessSeconds: integer("max_lateness_seconds"),
  scope: jsonb("scope").notNull(),
  budgetMicrousd: money("budget_microusd"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  version: version(),
}, (t) => [uniqueIndex("routines_user_id_id_unique").on(t.userId, t.id)]);

// Phase 04 version storage only. The scheduler and authorized writer are not
// mounted. The optional approval reference is opaque here, never authorization.
export const routineVersions = pgTable(
  "routine_versions",
  {
    id: id(),
    userId: userId(),
    routineId: uuid("routine_id").notNull(),
    versionNo: integer("version_no").notNull(),
    specHash: text("spec_hash").notNull(),
    spec: jsonb("spec").notNull(),
    scopeSnapshot: jsonb("scope_snapshot").notNull(),
    approvalRef: uuid("approval_ref"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "routine_versions_owner_routine_fk",
      columns: [t.userId, t.routineId],
      foreignColumns: [routines.userId, routines.id],
    }),
    uniqueIndex("routine_versions_routine_version_unique").on(t.routineId, t.versionNo),
    uniqueIndex("routine_versions_owner_routine_id_unique").on(t.userId, t.routineId, t.id),
    check("routine_versions_version_positive", sql`${t.versionNo} > 0`),
    check("routine_versions_spec_hash_shape", sql`${t.specHash} ~ '^[0-9a-f]{64}$'`),
    check("routine_versions_spec_object", sql`jsonb_typeof(${t.spec}) = 'object'`),
    check("routine_versions_scope_object", sql`jsonb_typeof(${t.scopeSnapshot}) = 'object'`),
  ],
);

export const occurrences = pgTable(
  "occurrences",
  {
    id: id(),
    userId: userId(),
    routineId: uuid("routine_id").notNull(),
    scheduleVersion: integer("schedule_version").notNull(),
    // Nullable for existing rows; new writers must supply the whole identity.
    routineVersionId: uuid("routine_version_id"),
    occurrenceKind: varchar("occurrence_kind", { length: 16 })
      .$type<"SCHEDULED" | "MANUAL" | "CONDITION" | "COALESCED">(),
    timeIdentity: text("time_identity"),
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull(),
    occurrenceKey: text("occurrence_key").notNull(),
    taskId: uuid("task_id"),
    status: varchar("status", { length: 16 })
      .$type<"CREATED" | "QUEUED" | "SKIPPED" | "CANCELLED" | "FINISHED">()
      .notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("occurrences_routine_key_unique").on(t.routineId, t.occurrenceKey),
    foreignKey({ columns: [t.routineId], foreignColumns: [routines.id] }),
    foreignKey({
      name: "occurrences_owner_routine_version_fk",
      columns: [t.userId, t.routineId, t.routineVersionId],
      foreignColumns: [routineVersions.userId, routineVersions.routineId, routineVersions.id],
    }),
    uniqueIndex("occurrences_scheduled_time_identity_unique")
      .on(t.routineId, t.timeIdentity)
      .where(sql`${t.occurrenceKind} = 'SCHEDULED'`),
    check("occurrences_explicit_identity_complete", sql`(
      ${t.routineVersionId} IS NULL AND ${t.occurrenceKind} IS NULL AND ${t.timeIdentity} IS NULL
    ) OR (
      ${t.routineVersionId} IS NOT NULL AND ${t.occurrenceKind} IS NOT NULL AND ${t.timeIdentity} IS NOT NULL
      AND ${t.occurrenceKind} IN ('SCHEDULED', 'MANUAL', 'CONDITION', 'COALESCED')
      AND ${t.timeIdentity} = btrim(${t.timeIdentity}) AND length(${t.timeIdentity}) BETWEEN 1 AND 256
    )`),
  ],
);

// ---------------------------------------------------------------------------
// Finance: pricing, limits, buckets, reservations, ledger
// ---------------------------------------------------------------------------

export const pricingVersions = pgTable(
  "pricing_versions",
  {
    id: id(),
    slotVersion: text("slot_version").notNull(),
    provider: text("provider").notNull(),
    modelId: text("model_id").notNull(),
    currency: varchar("currency", { length: 3 }).notNull(),
    unitRates: jsonb("unit_rates").notNull(),
    sourceRef: text("source_ref").notNull(),
    validFrom: timestamp("valid_from", { withTimezone: true }).notNull(),
    validUntil: timestamp("valid_until", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("pricing_versions_id_unique").on(t.id)],
);

export const budgetLimits = pgTable(
  "budget_limits",
  {
    id: id(),
    userId: userId(),
    scope: varchar("scope", { length: 16 })
      .$type<"DAILY" | "MONTHLY" | "MISSION">()
      .notNull(),
    scopeRef: text("scope_ref"),
    limitMicrousd: money("limit_microusd"),
    periodKey: text("period_key"),
    effectiveFrom: timestamp("effective_from", { withTimezone: true }).notNull(),
    version: version(),
    createdAt: createdAt(),
  },
  (t) => [index("budget_limits_user_scope_idx").on(t.userId, t.scope)],
);

export const budgetBuckets = pgTable(
  "budget_buckets",
  {
    id: id(),
    userId: userId(),
    scope: varchar("scope", { length: 16 })
      .$type<"DAILY" | "MONTHLY" | "MISSION">()
      .notNull(),
    bucketKey: text("bucket_key").notNull(),
    limitMicrousd: money("limit_microusd"),
    reservedMicrousd: money("reserved_microusd"),
    spentMicrousd: money("spent_microusd"),
    version: version(),
  },
  (t) => [
    uniqueIndex("budget_buckets_unique").on(t.userId, t.scope, t.bucketKey),
    uniqueIndex("budget_buckets_user_id_unique").on(t.userId, t.id),
  ],
);

export const budgetReservations = pgTable(
  "budget_reservations",
  {
    id: id(),
    userId: userId(),
    operationId: uuid("operation_id").notNull(),
    attemptNo: integer("attempt_no").notNull(),
    amountMicrousd: money("amount_microusd"),
    pricingVersion: text("pricing_version").notNull(),
    status: varchar("status", { length: 16 })
      .$type<"HELD" | "SETTLED" | "RELEASED" | "UNCERTAIN">()
      .notNull(),
    createdAt: createdAt(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("budget_reservations_attempt_unique").on(t.operationId, t.attemptNo),
    uniqueIndex("budget_reservations_user_id_unique").on(t.userId, t.id),
    foreignKey({
      columns: [t.userId, t.operationId],
      foreignColumns: [operations.userId, operations.id],
    }),
  ],
);

export const reservationBuckets = pgTable(
  "reservation_buckets",
  {
    reservationId: uuid("reservation_id").notNull(),
    bucketId: uuid("bucket_id").notNull(),
    amountMicrousd: money("amount_microusd"),
  },
  (t) => [
    primaryKey({ columns: [t.reservationId, t.bucketId] }),
    foreignKey({ columns: [t.reservationId], foreignColumns: [budgetReservations.id] }),
    foreignKey({ columns: [t.bucketId], foreignColumns: [budgetBuckets.id] }),
  ],
);

export const costLedger = pgTable(
  "cost_ledger",
  {
    id: id(),
    userId: userId(),
    reservationId: uuid("reservation_id"),
    operationId: uuid("operation_id"),
    attemptId: uuid("attempt_id"),
    category: text("category").notNull(),
    amountMicrousd: money("amount_microusd"),
    entryType: varchar("entry_type", { length: 16 })
      .$type<"CHARGE" | "ADJUSTMENT" | "REFUND">()
      .notNull(),
    accuracy: varchar("accuracy", { length: 16 })
      .$type<"ESTIMATED" | "REPORTED" | "VERIFIED">()
      .notNull(),
    providerUsageRef: text("provider_usage_ref"),
    pricingVersion: text("pricing_version"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
    eventKey: text("event_key").notNull(),
  },
  (t) => [uniqueIndex("cost_ledger_event_key_unique").on(t.eventKey)],
);

// ---------------------------------------------------------------------------
// Artifacts, uploads, deliveries
// ---------------------------------------------------------------------------

export const artifacts = pgTable(
  "artifacts",
  {
    id: id(),
    userId: userId(),
    projectId: uuid("project_id"),
    taskId: uuid("task_id"),
    kind: text("kind").notNull(),
    displayName: text("display_name").notNull(),
    status: varchar("status", { length: 16 }).notNull(),
    currentVersionId: uuid("current_version_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (t) => [uniqueIndex("artifacts_user_id_unique").on(t.userId, t.id)],
);

export const artifactVersions = pgTable(
  "artifact_versions",
  {
    id: id(),
    userId: userId(),
    artifactId: uuid("artifact_id").notNull(),
    versionNo: integer("version_no").notNull(),
    storageKey: text("storage_key").notNull(),
    sha256: text("sha256").notNull(),
    byteSize: bigint("byte_size", { mode: "number" }).notNull(),
    mimeType: text("mime_type").notNull(),
    status: varchar("status", { length: 16 })
      .$type<"STAGING" | "READY" | "QUARANTINED" | "DELETED">()
      .notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("artifact_versions_unique").on(t.artifactId, t.versionNo),
    uniqueIndex("artifact_versions_storage_key_unique").on(t.storageKey),
    foreignKey({
      columns: [t.userId, t.artifactId],
      foreignColumns: [artifacts.userId, artifacts.id],
    }),
  ],
);

export const uploads = pgTable("uploads", {
  id: id(),
  userId: userId(),
  artifactId: uuid("artifact_id").notNull(),
  purpose: text("purpose"),
  mimeDeclared: text("mime_declared"),
  actualMime: text("actual_mime"),
  expectedBytes: bigint("expected_bytes", { mode: "number" }).notNull(),
  expectedHash: text("expected_hash"),
  totalParts: integer("total_parts"),
  manifestRef: text("manifest_ref"),
  failureReason: text("failure_reason"),
  status: varchar("status", { length: 16 }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const uploadParts = pgTable(
  "upload_parts",
  {
    id: id(),
    userId: userId(),
    uploadId: uuid("upload_id").notNull(),
    partNo: integer("part_no").notNull(),
    byteSize: bigint("byte_size", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    storageKey: text("storage_key").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("upload_parts_unique").on(t.uploadId, t.partNo),
    foreignKey({ columns: [t.uploadId], foreignColumns: [uploads.id] }),
  ],
);

export const deliveryReceipts = pgTable(
  "delivery_receipts",
  {
    id: id(),
    userId: userId(),
    channel: text("channel").notNull(),
    eventKey: text("event_key").notNull(),
    resourceId: text("resource_id"),
    status: varchar("status", { length: 16 }).notNull(),
    providerRef: text("provider_ref"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("delivery_receipts_unique").on(t.userId, t.channel, t.eventKey)],
);

// ---------------------------------------------------------------------------
// Audit, versions, future bindings (tables exist; features activate later)
// ---------------------------------------------------------------------------

export const auditEvents = pgTable("audit_events", {
  id: id(),
  userId: uuid("user_id"),
  actorType: text("actor_type").notNull(),
  actorId: text("actor_id"),
  eventType: text("event_type").notNull(),
  resourceType: text("resource_type").notNull(),
  resourceId: text("resource_id"),
  correlationId: text("correlation_id"),
  safeMetadata: jsonb("safe_metadata").notNull().default({}),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
});

export const promptVersions = pgTable(
  "prompt_versions",
  {
    id: id(),
    userId: uuid("user_id"),
    version: integer("version").notNull(),
    contentHash: text("content_hash").notNull(),
    sourceRef: text("source_ref").notNull(),
    approvalRef: text("approval_ref"),
    status: varchar("status", { length: 16 })
      .$type<"CANDIDATE" | "APPROVED" | "RETIRED">()
      .notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("prompt_versions_unique").on(t.userId, t.version)],
);

export const personalityVersions = pgTable(
  "personality_versions",
  {
    id: id(),
    userId: uuid("user_id"),
    version: integer("version").notNull(),
    contentHash: text("content_hash").notNull(),
    sourceRef: text("source_ref").notNull(),
    approvalRef: text("approval_ref"),
    status: varchar("status", { length: 16 })
      .$type<"CANDIDATE" | "APPROVED" | "RETIRED">()
      .notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("personality_versions_unique").on(t.userId, t.version)],
);

export const skillVersions = pgTable(
  "skill_versions",
  {
    id: id(),
    userId: uuid("user_id"),
    skillId: text("skill_id").notNull(),
    version: integer("version").notNull(),
    contentHash: text("content_hash").notNull(),
    sourceRef: text("source_ref").notNull(),
    approvalRef: text("approval_ref"),
    grantedPermissions: jsonb("granted_permissions").notNull().default([]),
    status: varchar("status", { length: 16 })
      .$type<"CANDIDATE" | "APPROVED" | "RETIRED">()
      .notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("skill_versions_unique").on(t.skillId, t.version)],
);

export const evalRuns = pgTable("eval_runs", {
  id: id(),
  userId: uuid("user_id"),
  suiteVersion: text("suite_version").notNull(),
  modelSlotVersion: text("model_slot_version").notNull(),
  sha: text("sha").notNull(),
  metrics: jsonb("metrics").notNull(),
  evidenceRef: text("evidence_ref").notNull(),
  status: varchar("status", { length: 16 }).notNull(),
  createdAt: createdAt(),
});

/** Service OAuth credentials (Fase 05): ciphertext only, never plaintext. */
export const oauthCredentials = pgTable(
  "oauth_credentials",
  {
    id: id(),
    userId: userId(),
    provider: text("provider").notNull(),
    service: text("service").notNull(),
    subject: text("subject").notNull(),
    scopeSet: jsonb("scope_set").notNull(),
    ciphertext: text("ciphertext").notNull(),
    keyVersion: text("key_version").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("oauth_credentials_unique").on(t.userId, t.provider, t.service, t.subject),
  ],
);

export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: id(),
    userId: userId(),
    endpointHash: text("endpoint_hash").notNull(),
    encryptedSubscription: text("encrypted_subscription").notNull(),
    status: varchar("status", { length: 16 }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("push_subscriptions_unique").on(t.userId, t.endpointHash)],
);

export const routineConditionStates = pgTable(
  "routine_condition_states",
  {
    userId: uuid("user_id").notNull(),
    routineId: uuid("routine_id").notNull(),
    routineVersionId: uuid("routine_version_id").notNull(),
    sampleCount: integer("sample_count").notNull(),
    matched: boolean("matched").notNull(),
    transitionSeq: integer("transition_seq").notNull(),
  },
  (t) => [
    primaryKey({ name: "routine_condition_states_pk", columns: [t.userId, t.routineId, t.routineVersionId] }),
    foreignKey({
      name: "routine_condition_states_revision_fk",
      columns: [t.userId, t.routineId, t.routineVersionId],
      foreignColumns: [routineVersions.userId, routineVersions.routineId, routineVersions.id],
    }),
    check("routine_condition_states_valid", sql`${t.sampleCount} BETWEEN 0 AND 100000 AND ${t.transitionSeq} BETWEEN 0 AND 1`),
  ],
);
