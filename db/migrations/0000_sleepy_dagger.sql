CREATE TABLE "api_idempotency" (
	"user_id" uuid NOT NULL,
	"route_key" text NOT NULL,
	"request_id" text NOT NULL,
	"payload_hash" text NOT NULL,
	"response_ref" text,
	"status" varchar(16) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	CONSTRAINT "api_idempotency_user_id_route_key_request_id_pk" PRIMARY KEY("user_id","route_key","request_id")
);
--> statement-breakpoint
CREATE TABLE "approval_dispatches" (
	"approval_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"attempt_no" integer NOT NULL,
	"authorized_cost_microusd" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_dispatches_operation_id_attempt_no_pk" PRIMARY KEY("operation_id","attempt_no")
);
--> statement-breakpoint
CREATE TABLE "approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"operation_id" uuid,
	"task_id" uuid NOT NULL,
	"action" text NOT NULL,
	"resource" text NOT NULL,
	"params_hash" text NOT NULL,
	"max_cost_microusd" bigint NOT NULL,
	"max_dispatches" integer DEFAULT 1 NOT NULL,
	"consumed_dispatches" integer DEFAULT 0 NOT NULL,
	"consumed_cost_microusd" bigint NOT NULL,
	"nonce_hash" text NOT NULL,
	"status" varchar(16) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"approved_at" timestamp with time zone,
	"consumed_at" timestamp with time zone,
	"decided_by" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "artifact_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"artifact_id" uuid NOT NULL,
	"version_no" integer NOT NULL,
	"storage_key" text NOT NULL,
	"sha256" text NOT NULL,
	"byte_size" bigint NOT NULL,
	"mime_type" text NOT NULL,
	"status" varchar(16) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "artifacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"project_id" uuid,
	"task_id" uuid,
	"kind" text NOT NULL,
	"display_name" text NOT NULL,
	"status" varchar(16) NOT NULL,
	"current_version_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid,
	"actor_type" text NOT NULL,
	"actor_id" text,
	"event_type" text NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" text,
	"correlation_id" text,
	"safe_metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_flows" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"state_hash" text NOT NULL,
	"nonce_hash" text NOT NULL,
	"pkce_verifier_encrypted" text NOT NULL,
	"return_path" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "budget_buckets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"scope" varchar(16) NOT NULL,
	"bucket_key" text NOT NULL,
	"limit_microusd" bigint NOT NULL,
	"reserved_microusd" bigint NOT NULL,
	"spent_microusd" bigint NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "budget_limits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"scope" varchar(16) NOT NULL,
	"scope_ref" text,
	"limit_microusd" bigint NOT NULL,
	"period_key" text,
	"effective_from" timestamp with time zone NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "budget_reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"attempt_no" integer NOT NULL,
	"amount_microusd" bigint NOT NULL,
	"pricing_version" text NOT NULL,
	"status" varchar(16) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "checkpoints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"step_id" uuid NOT NULL,
	"plan_version_id" uuid NOT NULL,
	"fence" integer NOT NULL,
	"checkpoint_no" integer NOT NULL,
	"manifest_ref" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "commitments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"project_id" uuid,
	"task_id" uuid,
	"source_message_id" uuid,
	"owner_type" varchar(16) NOT NULL,
	"title" text NOT NULL,
	"due_at" timestamp with time zone,
	"status" varchar(16) NOT NULL,
	"waiting_reason" text,
	"evidence_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "context_summaries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"project_id" uuid,
	"source_seq_start" integer NOT NULL,
	"source_seq_end" integer NOT NULL,
	"content" text NOT NULL,
	"source_manifest" jsonb NOT NULL,
	"valid" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" varchar(16) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cost_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"reservation_id" uuid,
	"operation_id" uuid,
	"attempt_id" uuid,
	"category" text NOT NULL,
	"amount_microusd" bigint NOT NULL,
	"entry_type" varchar(16) NOT NULL,
	"accuracy" varchar(16) NOT NULL,
	"provider_usage_ref" text,
	"pricing_version" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"event_key" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "delivery_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"event_key" text NOT NULL,
	"resource_id" text,
	"status" varchar(16) NOT NULL,
	"provider_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "eval_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid,
	"suite_version" text NOT NULL,
	"model_slot_version" text NOT NULL,
	"sha" text NOT NULL,
	"metrics" jsonb NOT NULL,
	"evidence_ref" text NOT NULL,
	"status" varchar(16) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "execution_locks" (
	"lock_name" text PRIMARY KEY NOT NULL,
	"owner" text,
	"fence" integer DEFAULT 0 NOT NULL,
	"lease_until" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "goals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"project_id" uuid,
	"title" text NOT NULL,
	"description" text,
	"status" varchar(16) NOT NULL,
	"target_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inbox_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"event_key" text NOT NULL,
	"processed_at" timestamp with time zone NOT NULL,
	"result_ref" text
);
--> statement-breakpoint
CREATE TABLE "memories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"project_id" uuid,
	"category" varchar(16) NOT NULL,
	"type" varchar(16) NOT NULL,
	"status" varchar(16) NOT NULL,
	"canonical_key" text,
	"content" text NOT NULL,
	"source_kind" text NOT NULL,
	"source_ref" text,
	"confidence" integer,
	"sensitivity" varchar(16) NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_until" timestamp with time zone,
	"last_confirmed_at" timestamp with time zone,
	"supersedes_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memory_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"memory_id" uuid NOT NULL,
	"source_type" text NOT NULL,
	"source_id" text NOT NULL,
	"source_version" text,
	"excerpt_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "message_segments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"segment_no" integer NOT NULL,
	"content_ref" text,
	"content_text" text,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"client_message_id" text,
	"role" varchar(16) NOT NULL,
	"content_ref" text,
	"content_text" text,
	"project_id" uuid,
	"reply_to_id" uuid,
	"revision_of_id" uuid,
	"generation_id" text,
	"status" varchar(16) NOT NULL,
	"seq" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"service" text NOT NULL,
	"subject" text NOT NULL,
	"scope_set" jsonb NOT NULL,
	"ciphertext" text NOT NULL,
	"key_version" text NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "occurrences" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"routine_id" uuid NOT NULL,
	"schedule_version" integer NOT NULL,
	"scheduled_for" timestamp with time zone NOT NULL,
	"occurrence_key" text NOT NULL,
	"task_id" uuid,
	"status" varchar(16) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "operation_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"attempt_no" integer NOT NULL,
	"reservation_id" uuid,
	"status" varchar(16) NOT NULL,
	"started_at" timestamp with time zone,
	"dispatch_started_at" timestamp with time zone,
	"dispatch_authorized_epoch" integer,
	"finished_at" timestamp with time zone,
	"error_code" text,
	"provider_ref" text,
	"usage_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"step_id" uuid NOT NULL,
	"tool_id" text NOT NULL,
	"tool_version" integer NOT NULL,
	"params_hash" text NOT NULL,
	"risk" varchar(24) NOT NULL,
	"status" varchar(16) NOT NULL,
	"correlation_key" text NOT NULL,
	"provider_ref" text,
	"approval_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"aggregate_id" uuid NOT NULL,
	"event_key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_until" timestamp with time zone,
	"published_at" timestamp with time zone,
	"delivery_count" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "personality_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid,
	"version" integer NOT NULL,
	"content_hash" text NOT NULL,
	"source_ref" text NOT NULL,
	"approval_ref" text,
	"status" varchar(16) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "plan_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"version_no" integer NOT NULL,
	"previous_version_id" uuid,
	"objective" text NOT NULL,
	"expected_result" text NOT NULL,
	"criteria" jsonb NOT NULL,
	"dependencies" jsonb NOT NULL,
	"constraints" jsonb NOT NULL,
	"hypotheses" jsonb NOT NULL,
	"strategy" text NOT NULL,
	"alternatives" jsonb NOT NULL,
	"planned_steps" jsonb,
	"schema_version" integer,
	"estimated_cost_microusd" bigint NOT NULL,
	"review_condition" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pricing_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slot_version" text NOT NULL,
	"provider" text NOT NULL,
	"model_id" text NOT NULL,
	"currency" varchar(3) NOT NULL,
	"unit_rates" jsonb NOT NULL,
	"source_ref" text NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_context_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"relation" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"status" varchar(16) NOT NULL,
	"description" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "prompt_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid,
	"version" integer NOT NULL,
	"content_hash" text NOT NULL,
	"source_ref" text NOT NULL,
	"approval_ref" text,
	"status" varchar(16) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "push_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"endpoint_hash" text NOT NULL,
	"encrypted_subscription" text NOT NULL,
	"status" varchar(16) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reconciliation_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"method" text NOT NULL,
	"observed_status" text NOT NULL,
	"evidence_ref" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reservation_buckets" (
	"reservation_id" uuid NOT NULL,
	"bucket_id" uuid NOT NULL,
	"amount_microusd" bigint NOT NULL,
	CONSTRAINT "reservation_buckets_reservation_id_bucket_id_pk" PRIMARY KEY("reservation_id","bucket_id")
);
--> statement-breakpoint
CREATE TABLE "routines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"project_id" uuid,
	"name" text NOT NULL,
	"spec" jsonb NOT NULL,
	"timezone" text NOT NULL,
	"schedule_version" integer DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"next_due_at" timestamp with time zone,
	"late_policy" varchar(24) NOT NULL,
	"max_lateness_seconds" integer,
	"scope" jsonb NOT NULL,
	"budget_microusd" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"reauthenticated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "skill_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid,
	"skill_id" text NOT NULL,
	"version" integer NOT NULL,
	"content_hash" text NOT NULL,
	"source_ref" text NOT NULL,
	"approval_ref" text,
	"status" varchar(16) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "step_dependencies" (
	"user_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"step_id" uuid NOT NULL,
	"depends_on_step_id" uuid NOT NULL,
	CONSTRAINT "step_dependencies_step_id_depends_on_step_id_pk" PRIMARY KEY("step_id","depends_on_step_id")
);
--> statement-breakpoint
CREATE TABLE "steps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"plan_version_id" uuid NOT NULL,
	"step_key" text NOT NULL,
	"kind" varchar(16) NOT NULL,
	"status" varchar(16) NOT NULL,
	"input_ref" text,
	"output_ref" text,
	"operation_id" uuid,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"checkpoint_ref" text,
	"deadline_at" timestamp with time zone,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" text,
	"lease_until" timestamp with time zone,
	"fence" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "system_controls" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"dispatch_enabled" boolean DEFAULT false NOT NULL,
	"control_epoch" integer DEFAULT 0 NOT NULL,
	"reason" text,
	"changed_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "task_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"event_seq" integer NOT NULL,
	"event_type" text NOT NULL,
	"from_status" text,
	"to_status" text,
	"actor_type" text NOT NULL,
	"actor_id" text,
	"reason_code" text NOT NULL,
	"evidence_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"conversation_id" uuid,
	"project_id" uuid,
	"parent_task_id" uuid,
	"root_task_id" uuid,
	"kind" varchar(24) NOT NULL,
	"title" text NOT NULL,
	"objective" text NOT NULL,
	"acceptance" jsonb NOT NULL,
	"authorized_scope" jsonb,
	"status" varchar(24) NOT NULL,
	"reason_code" text,
	"consequence" text,
	"priority" integer DEFAULT 3 NOT NULL,
	"deadline_at" timestamp with time zone,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"next_wake_at" timestamp with time zone,
	"eligible_wait_since" timestamp with time zone,
	"last_served_at" timestamp with time zone,
	"active_plan_version" integer,
	"cancel_requested_at" timestamp with time zone,
	"pause_requested_at" timestamp with time zone,
	"lease_owner" text,
	"lease_until" timestamp with time zone,
	"fence" integer DEFAULT 0 NOT NULL,
	"result_version" integer,
	"result_ref" text,
	"source_message_id" uuid,
	"request_hash" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tool_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"input_redacted_ref" text,
	"result_ref" text,
	"status" varchar(16) NOT NULL,
	"evidence_ref" text,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "upload_parts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"upload_id" uuid NOT NULL,
	"part_no" integer NOT NULL,
	"byte_size" bigint NOT NULL,
	"sha256" text NOT NULL,
	"storage_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "uploads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"artifact_id" uuid NOT NULL,
	"purpose" text,
	"mime_declared" text,
	"actual_mime" text,
	"expected_bytes" bigint NOT NULL,
	"expected_hash" text,
	"total_parts" integer,
	"manifest_ref" text,
	"failure_reason" text,
	"status" varchar(16) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_settings" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"preferred_name" text NOT NULL,
	"timezone" text NOT NULL,
	"locale" text NOT NULL,
	"notification_preferences" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"google_issuer" text NOT NULL,
	"google_sub" text NOT NULL,
	"email" text,
	"display_name" text NOT NULL,
	"status" varchar(16) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "artifacts_user_id_unique" ON "artifacts" USING btree ("user_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_user_id_unique" ON "conversations" USING btree ("user_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "memories_user_id_unique" ON "memories" USING btree ("user_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_user_id_unique" ON "messages" USING btree ("user_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "operations_user_id_unique" ON "operations" USING btree ("user_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "projects_user_id_unique" ON "projects" USING btree ("user_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "steps_user_id_unique" ON "steps" USING btree ("user_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_user_id_unique" ON "tasks" USING btree ("user_id","id");--> statement-breakpoint
ALTER TABLE "api_idempotency" ADD CONSTRAINT "api_idempotency_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_dispatches" ADD CONSTRAINT "approval_dispatches_approval_id_approvals_id_fk" FOREIGN KEY ("approval_id") REFERENCES "public"."approvals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_user_id_task_id_tasks_user_id_id_fk" FOREIGN KEY ("user_id","task_id") REFERENCES "public"."tasks"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_versions" ADD CONSTRAINT "artifact_versions_user_id_artifact_id_artifacts_user_id_id_fk" FOREIGN KEY ("user_id","artifact_id") REFERENCES "public"."artifacts"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_reservations" ADD CONSTRAINT "budget_reservations_user_id_operation_id_operations_user_id_id_fk" FOREIGN KEY ("user_id","operation_id") REFERENCES "public"."operations"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkpoints" ADD CONSTRAINT "checkpoints_user_id_task_id_tasks_user_id_id_fk" FOREIGN KEY ("user_id","task_id") REFERENCES "public"."tasks"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_sources" ADD CONSTRAINT "memory_sources_user_id_memory_id_memories_user_id_id_fk" FOREIGN KEY ("user_id","memory_id") REFERENCES "public"."memories"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_segments" ADD CONSTRAINT "message_segments_user_id_message_id_messages_user_id_id_fk" FOREIGN KEY ("user_id","message_id") REFERENCES "public"."messages"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_user_id_conversation_id_conversations_user_id_id_fk" FOREIGN KEY ("user_id","conversation_id") REFERENCES "public"."conversations"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "occurrences" ADD CONSTRAINT "occurrences_routine_id_routines_id_fk" FOREIGN KEY ("routine_id") REFERENCES "public"."routines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operation_attempts" ADD CONSTRAINT "operation_attempts_user_id_operation_id_operations_user_id_id_fk" FOREIGN KEY ("user_id","operation_id") REFERENCES "public"."operations"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operations" ADD CONSTRAINT "operations_user_id_task_id_tasks_user_id_id_fk" FOREIGN KEY ("user_id","task_id") REFERENCES "public"."tasks"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_versions" ADD CONSTRAINT "plan_versions_user_id_task_id_tasks_user_id_id_fk" FOREIGN KEY ("user_id","task_id") REFERENCES "public"."tasks"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_context_links" ADD CONSTRAINT "project_context_links_user_id_project_id_projects_user_id_id_fk" FOREIGN KEY ("user_id","project_id") REFERENCES "public"."projects"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservation_buckets" ADD CONSTRAINT "reservation_buckets_reservation_id_budget_reservations_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "public"."budget_reservations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservation_buckets" ADD CONSTRAINT "reservation_buckets_bucket_id_budget_buckets_id_fk" FOREIGN KEY ("bucket_id") REFERENCES "public"."budget_buckets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "step_dependencies" ADD CONSTRAINT "step_dependencies_user_id_step_id_steps_user_id_id_fk" FOREIGN KEY ("user_id","step_id") REFERENCES "public"."steps"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "step_dependencies" ADD CONSTRAINT "step_dependencies_user_id_depends_on_step_id_steps_user_id_id_fk" FOREIGN KEY ("user_id","depends_on_step_id") REFERENCES "public"."steps"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "steps" ADD CONSTRAINT "steps_user_id_task_id_tasks_user_id_id_fk" FOREIGN KEY ("user_id","task_id") REFERENCES "public"."tasks"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_controls" ADD CONSTRAINT "system_controls_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_events" ADD CONSTRAINT "task_events_user_id_task_id_tasks_user_id_id_fk" FOREIGN KEY ("user_id","task_id") REFERENCES "public"."tasks"("user_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "upload_parts" ADD CONSTRAINT "upload_parts_upload_id_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."uploads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_settings" ADD CONSTRAINT "user_settings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "approvals_nonce_hash_unique" ON "approvals" USING btree ("nonce_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "artifact_versions_unique" ON "artifact_versions" USING btree ("artifact_id","version_no");--> statement-breakpoint
CREATE UNIQUE INDEX "artifact_versions_storage_key_unique" ON "artifact_versions" USING btree ("storage_key");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_flows_state_hash_unique" ON "auth_flows" USING btree ("state_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "budget_buckets_unique" ON "budget_buckets" USING btree ("user_id","scope","bucket_key");--> statement-breakpoint
CREATE UNIQUE INDEX "budget_buckets_user_id_unique" ON "budget_buckets" USING btree ("user_id","id");--> statement-breakpoint
CREATE INDEX "budget_limits_user_scope_idx" ON "budget_limits" USING btree ("user_id","scope");--> statement-breakpoint
CREATE UNIQUE INDEX "budget_reservations_attempt_unique" ON "budget_reservations" USING btree ("operation_id","attempt_no");--> statement-breakpoint
CREATE UNIQUE INDEX "budget_reservations_user_id_unique" ON "budget_reservations" USING btree ("user_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "checkpoints_step_no_unique" ON "checkpoints" USING btree ("step_id","checkpoint_no");--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_one_main_per_user" ON "conversations" USING btree ("user_id") WHERE kind = 'MAIN';--> statement-breakpoint
CREATE UNIQUE INDEX "cost_ledger_event_key_unique" ON "cost_ledger" USING btree ("event_key");--> statement-breakpoint
CREATE UNIQUE INDEX "delivery_receipts_unique" ON "delivery_receipts" USING btree ("user_id","channel","event_key");--> statement-breakpoint
CREATE UNIQUE INDEX "inbox_receipts_event_key_unique" ON "inbox_receipts" USING btree ("event_key");--> statement-breakpoint
CREATE INDEX "memories_user_status_idx" ON "memories" USING btree ("user_id","status");--> statement-breakpoint
CREATE INDEX "memory_sources_memory_idx" ON "memory_sources" USING btree ("memory_id");--> statement-breakpoint
CREATE INDEX "memory_sources_source_idx" ON "memory_sources" USING btree ("source_type","source_id");--> statement-breakpoint
CREATE UNIQUE INDEX "message_segments_unique" ON "message_segments" USING btree ("message_id","segment_no");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_conversation_seq_unique" ON "messages" USING btree ("conversation_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_user_client_id_unique" ON "messages" USING btree ("user_id","client_message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_credentials_unique" ON "oauth_credentials" USING btree ("user_id","provider","service","subject");--> statement-breakpoint
CREATE UNIQUE INDEX "occurrences_routine_key_unique" ON "occurrences" USING btree ("routine_id","occurrence_key");--> statement-breakpoint
CREATE UNIQUE INDEX "operation_attempts_unique" ON "operation_attempts" USING btree ("operation_id","attempt_no");--> statement-breakpoint
CREATE UNIQUE INDEX "operations_user_correlation_unique" ON "operations" USING btree ("user_id","correlation_key");--> statement-breakpoint
CREATE UNIQUE INDEX "outbox_event_key_unique" ON "outbox" USING btree ("event_key");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("published_at","available_at");--> statement-breakpoint
CREATE UNIQUE INDEX "personality_versions_unique" ON "personality_versions" USING btree ("user_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "plan_versions_task_version_unique" ON "plan_versions" USING btree ("task_id","version_no");--> statement-breakpoint
CREATE UNIQUE INDEX "pricing_versions_id_unique" ON "pricing_versions" USING btree ("id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_context_links_unique" ON "project_context_links" USING btree ("project_id","entity_type","entity_id","relation");--> statement-breakpoint
CREATE UNIQUE INDEX "projects_user_slug_unique" ON "projects" USING btree ("user_id","slug");--> statement-breakpoint
CREATE UNIQUE INDEX "prompt_versions_unique" ON "prompt_versions" USING btree ("user_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "push_subscriptions_unique" ON "push_subscriptions" USING btree ("user_id","endpoint_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_token_hash_unique" ON "sessions" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "sessions_user_expires_idx" ON "sessions" USING btree ("user_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "skill_versions_unique" ON "skill_versions" USING btree ("skill_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "steps_task_key_unique" ON "steps" USING btree ("task_id","step_key");--> statement-breakpoint
CREATE UNIQUE INDEX "task_events_task_seq_unique" ON "task_events" USING btree ("task_id","event_seq");--> statement-breakpoint
CREATE INDEX "tasks_queue_idx" ON "tasks" USING btree ("status","available_at","priority","deadline_at","created_at");--> statement-breakpoint
CREATE INDEX "tasks_user_updated_idx" ON "tasks" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "tool_runs_attempt_unique" ON "tool_runs" USING btree ("attempt_id");--> statement-breakpoint
CREATE UNIQUE INDEX "upload_parts_unique" ON "upload_parts" USING btree ("upload_id","part_no");--> statement-breakpoint
CREATE UNIQUE INDEX "users_issuer_sub_unique" ON "users" USING btree ("google_issuer","google_sub");