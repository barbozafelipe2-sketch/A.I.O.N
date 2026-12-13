ALTER TABLE "occurrences" ADD COLUMN "routine_version_id" uuid;--> statement-breakpoint
ALTER TABLE "occurrences" ADD COLUMN "occurrence_kind" varchar(16);--> statement-breakpoint
ALTER TABLE "occurrences" ADD COLUMN "time_identity" text;--> statement-breakpoint
CREATE UNIQUE INDEX "routine_versions_owner_routine_id_unique" ON "routine_versions" USING btree ("user_id","routine_id","id");--> statement-breakpoint
ALTER TABLE "occurrences" ADD CONSTRAINT "occurrences_owner_routine_version_fk" FOREIGN KEY ("user_id","routine_id","routine_version_id") REFERENCES "public"."routine_versions"("user_id","routine_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "occurrences_scheduled_time_identity_unique" ON "occurrences" USING btree ("routine_id","time_identity") WHERE "occurrences"."occurrence_kind" = 'SCHEDULED';--> statement-breakpoint
ALTER TABLE "occurrences" ADD CONSTRAINT "occurrences_explicit_identity_complete" CHECK ((
      "occurrences"."routine_version_id" IS NULL AND "occurrences"."occurrence_kind" IS NULL AND "occurrences"."time_identity" IS NULL
    ) OR (
      "occurrences"."routine_version_id" IS NOT NULL AND "occurrences"."occurrence_kind" IS NOT NULL AND "occurrences"."time_identity" IS NOT NULL
      AND "occurrences"."occurrence_kind" IN ('SCHEDULED', 'MANUAL', 'CONDITION', 'COALESCED')
      AND "occurrences"."time_identity" = btrim("occurrences"."time_identity") AND length("occurrences"."time_identity") BETWEEN 1 AND 256
    ));