CREATE TABLE "routine_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"routine_id" uuid NOT NULL,
	"version_no" integer NOT NULL,
	"spec_hash" text NOT NULL,
	"spec" jsonb NOT NULL,
	"scope_snapshot" jsonb NOT NULL,
	"approval_ref" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "routine_versions_version_positive" CHECK ("routine_versions"."version_no" > 0),
	CONSTRAINT "routine_versions_spec_hash_shape" CHECK ("routine_versions"."spec_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "routine_versions_spec_object" CHECK (jsonb_typeof("routine_versions"."spec") = 'object'),
	CONSTRAINT "routine_versions_scope_object" CHECK (jsonb_typeof("routine_versions"."scope_snapshot") = 'object')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "routines_user_id_id_unique" ON "routines" USING btree ("user_id","id");
--> statement-breakpoint
ALTER TABLE "routine_versions" ADD CONSTRAINT "routine_versions_owner_routine_fk" FOREIGN KEY ("user_id","routine_id") REFERENCES "public"."routines"("user_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "routine_versions_routine_version_unique" ON "routine_versions" USING btree ("routine_id","version_no");
