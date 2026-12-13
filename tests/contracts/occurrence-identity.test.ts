import {readFileSync} from 'node:fs';
import {expect,it} from 'vitest';

it('allows legacy rows and makes explicit scheduled time unique across versions',()=>{
 const migration=readFileSync(new URL('../../db/migrations/0003_occurrence_identity.sql',import.meta.url),'utf8');
 const mirror=readFileSync(new URL('../../netlify/database/migrations/0003_occurrence_identity.sql',import.meta.url),'utf8');
 expect(mirror).toBe(migration);
 const index=migration.indexOf('CREATE UNIQUE INDEX "routine_versions_owner_routine_id_unique"');
 const fk=migration.indexOf('FOREIGN KEY ("user_id","routine_id","routine_version_id") REFERENCES "public"."routine_versions"("user_id","routine_id","id")');
 expect(index).toBeGreaterThanOrEqual(0);
 expect(fk).toBeGreaterThan(index);
 expect(migration).toContain('("routine_id","time_identity") WHERE "occurrences"."occurrence_kind" = \'SCHEDULED\'');
 for(const statement of migration.split('--> statement-breakpoint')){
  expect(statement.trim()).toMatch(/^(?:ALTER TABLE .* ADD|CREATE UNIQUE INDEX)/);
 }
});
