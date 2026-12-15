-- DB-001. Manual staging candidate, not part of automatic migrations.
-- Apply only after staging validation and approval. Atomic, no data repair.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='60s';
DO $migration$
DECLARE link record;
BEGIN
  FOR link IN SELECT * FROM (VALUES
    ('tasks','aion_owner_task_parent_fk','parent_task_id','tasks'),
    ('tasks','aion_owner_task_root_fk','root_task_id','tasks'),
    ('tasks','aion_owner_task_project_fk','project_id','projects'),
    ('tasks','aion_owner_task_conversation_fk','conversation_id','conversations'),
    ('messages','aion_owner_message_project_fk','project_id','projects'),
    ('messages','aion_owner_message_reply_fk','reply_to_id','messages'),
    ('messages','aion_owner_message_revision_fk','revision_of_id','messages'),
    ('operations','aion_owner_operation_step_fk','step_id','steps'),
    ('artifacts','aion_owner_artifact_project_fk','project_id','projects'),
    ('artifacts','aion_owner_artifact_task_fk','task_id','tasks'),
    ('memories','aion_owner_memory_project_fk','project_id','projects')
  ) AS links(src, constraint_name, ref_column, dst)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
      WHERE conrelid=format('public.%I',link.src)::regclass AND conname=link.constraint_name) THEN
      EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (user_id,%I) REFERENCES public.%I(user_id,id) NOT VALID',
        link.src,link.constraint_name,link.ref_column,link.dst);
    END IF;
    EXECUTE format('ALTER TABLE public.%I VALIDATE CONSTRAINT %I',link.src,link.constraint_name);
  END LOOP;
END
$migration$;
CREATE OR REPLACE FUNCTION public.aion_check_reservation_bucket_owner()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $guard$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.budget_reservations r JOIN public.budget_buckets b ON b.user_id=r.user_id
     WHERE r.id=NEW.reservation_id AND b.id=NEW.bucket_id
       AND r.amount_microusd=NEW.amount_microusd AND NEW.amount_microusd>0
  ) THEN RAISE EXCEPTION 'AION_RESERVATION_BUCKET_INTEGRITY' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$guard$;
LOCK TABLE public.reservation_buckets,public.budget_reservations,public.budget_buckets IN SHARE ROW EXCLUSIVE MODE;
DO $verify$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.reservation_buckets e
      LEFT JOIN public.budget_reservations r ON r.id=e.reservation_id
      LEFT JOIN public.budget_buckets b ON b.id=e.bucket_id
     WHERE r.id IS NULL OR b.id IS NULL OR r.user_id IS DISTINCT FROM b.user_id
       OR e.amount_microusd IS DISTINCT FROM r.amount_microusd OR e.amount_microusd<=0
  ) THEN RAISE EXCEPTION 'AION_EXISTING_RESERVATION_BUCKET_INTEGRITY';
  END IF;
END
$verify$;
DROP TRIGGER IF EXISTS aion_reservation_bucket_owner_guard ON public.reservation_buckets;
CREATE TRIGGER aion_reservation_bucket_owner_guard BEFORE INSERT OR UPDATE
ON public.reservation_buckets FOR EACH ROW EXECUTE FUNCTION public.aion_check_reservation_bucket_owner();
COMMIT;
