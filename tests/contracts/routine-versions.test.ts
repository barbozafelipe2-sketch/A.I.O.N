import {readFileSync} from 'node:fs';
import {expect,it} from 'vitest';

it('adds owner-scoped routine versions without altering existing schedule state',()=>{
 const migration=readFileSync(new URL('../../db/migrations/0002_routine_versions.sql',import.meta.url),'utf8');
 expect(migration).toContain('CREATE TABLE "routine_versions"');
 const index=migration.indexOf('CREATE UNIQUE INDEX "routines_user_id_id_unique"');
 const fk=migration.indexOf('FOREIGN KEY ("user_id","routine_id") REFERENCES "public"."routines"("user_id","id")');
 expect(index).toBeGreaterThanOrEqual(0);
 expect(fk).toBeGreaterThan(index);
 expect(migration).toContain('ON "routine_versions" USING btree ("routine_id","version_no")');
 expect(migration).not.toMatch(/^\s*(?:DROP|UPDATE|TRUNCATE)\s/im);
});
