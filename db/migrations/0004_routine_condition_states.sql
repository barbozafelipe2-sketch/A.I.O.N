CREATE TABLE "routine_condition_states" (
	"user_id" uuid NOT NULL,
	"routine_id" uuid NOT NULL,
	"routine_version_id" uuid NOT NULL,
	"sample_count" integer NOT NULL,
	"matched" boolean NOT NULL,
	"transition_seq" integer NOT NULL,
	CONSTRAINT "routine_condition_states_pk" PRIMARY KEY("user_id","routine_id","routine_version_id"),
	CONSTRAINT "routine_condition_states_valid" CHECK ("routine_condition_states"."sample_count" BETWEEN 0 AND 100000 AND "routine_condition_states"."transition_seq" BETWEEN 0 AND 1)
);
--> statement-breakpoint
ALTER TABLE "routine_condition_states" ADD CONSTRAINT "routine_condition_states_revision_fk" FOREIGN KEY ("user_id","routine_id","routine_version_id") REFERENCES "public"."routine_versions"("user_id","routine_id","id") ON DELETE no action ON UPDATE no action;