-- Isolated RLS proof candidate. Deliberately not in automatic migrations.
-- On a new disposable database named aion_rls_disposable, as the staging
-- admin, set aion.rls_probe to DISPOSABLE_ONLY in this same psql session.
-- No app tables, live role changes, or committed side effects.
BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='10s';
DO $guard$
BEGIN
  IF current_database() <> 'aion_rls_disposable'
     OR current_setting('aion.rls_probe',true) IS DISTINCT FROM 'DISPOSABLE_ONLY' THEN
    RAISE EXCEPTION 'AION_RLS_DISPOSABLE_REQUIRED';
  END IF;
END
$guard$;
CREATE ROLE aion_rls_probe_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS
  NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE SCHEMA aion_rls_probe;
REVOKE ALL ON SCHEMA aion_rls_probe FROM PUBLIC;
GRANT USAGE ON SCHEMA aion_rls_probe TO aion_rls_probe_runtime;
CREATE TABLE aion_rls_probe.owner_rows(id integer PRIMARY KEY,owner_id uuid NOT NULL);
INSERT INTO aion_rls_probe.owner_rows VALUES
  (1,'11111111-1111-4111-8111-111111111111'),
  (2,'22222222-2222-4222-8222-222222222222');
ALTER TABLE aion_rls_probe.owner_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE aion_rls_probe.owner_rows FORCE ROW LEVEL SECURITY;
GRANT SELECT,INSERT,UPDATE,DELETE ON aion_rls_probe.owner_rows TO aion_rls_probe_runtime;
CREATE POLICY owner_scope ON aion_rls_probe.owner_rows TO aion_rls_probe_runtime
  USING (owner_id::text = nullif(current_setting('aion.owner_id',true),''))
  WITH CHECK (owner_id::text = nullif(current_setting('aion.owner_id',true),''));
SET LOCAL ROLE aion_rls_probe_runtime;
SELECT set_config('aion.owner_id','',true);
DO $probe$
DECLARE affected bigint;
BEGIN
  IF NOT row_security_active('aion_rls_probe.owner_rows'::regclass)
     OR EXISTS (SELECT 1 FROM aion_rls_probe.owner_rows) THEN
    RAISE EXCEPTION 'AION_RLS_MISSING_CONTEXT_NOT_CLOSED';
  END IF;
  PERFORM set_config('aion.owner_id','11111111-1111-4111-8111-111111111111',true);
  IF (SELECT array_agg(id ORDER BY id) FROM aion_rls_probe.owner_rows) IS DISTINCT FROM ARRAY[1] THEN
    RAISE EXCEPTION 'AION_RLS_CROSS_OWNER_READ';
  END IF;
  UPDATE aion_rls_probe.owner_rows SET id=22 WHERE id=2;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected<>0 THEN RAISE EXCEPTION 'AION_RLS_CROSS_OWNER_UPDATE'; END IF;
  DELETE FROM aion_rls_probe.owner_rows WHERE id=2;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected<>0 THEN RAISE EXCEPTION 'AION_RLS_CROSS_OWNER_DELETE'; END IF;
  BEGIN
    INSERT INTO aion_rls_probe.owner_rows VALUES (3,'22222222-2222-4222-8222-222222222222');
    RAISE EXCEPTION 'AION_RLS_CROSS_OWNER_INSERT';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE aion_rls_probe.owner_rows SET owner_id='22222222-2222-4222-8222-222222222222' WHERE id=1;
    RAISE EXCEPTION 'AION_RLS_OWNER_MOVE';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  INSERT INTO aion_rls_probe.owner_rows VALUES (3,'11111111-1111-4111-8111-111111111111');
  PERFORM set_config('aion.owner_id','22222222-2222-4222-8222-222222222222',true);
  IF (SELECT array_agg(id ORDER BY id) FROM aion_rls_probe.owner_rows) IS DISTINCT FROM ARRAY[2] THEN
    RAISE EXCEPTION 'AION_RLS_CONTEXT_SWITCH';
  END IF;
END
$probe$;
RESET ROLE;
ROLLBACK;
