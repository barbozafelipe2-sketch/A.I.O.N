import type {AuthSql} from "./postgres.js";

/** Read-only DB role/RLS inventory. This deliberately does not enable RLS:
 * the current owner-scoped queries and recovery workers need an explicit
 * least-privilege role/transaction-context design first. No row data,
 * passwords, URLs, role names or credentials are returned. */
const targetTables=["users","sessions","auth_flows","projects","conversations","messages",
  "message_segments","tasks","steps","plan_versions","operations","operation_attempts","approvals","approval_dispatches",
  "budget_limits","budget_buckets","budget_reservations","reservation_buckets",
  "cost_ledger","audit_events","oauth_credentials","artifacts","artifact_versions","memories","project_shares","system_controls","routines","user_settings","notifications"] as const;
type Row={table_name:string;row_security:boolean;force_row_security:boolean;owns_table:boolean;
  role_bypasses_rls:boolean;role_superuser:boolean;can_select:boolean;can_insert:boolean;
  can_update:boolean;can_delete:boolean;policy_count:number};
export async function inspectDatabaseIsolation(db:AuthSql){
  const {rows}=await db.query<Row>(`
    SELECT c.relname AS table_name,c.relrowsecurity AS row_security,c.relforcerowsecurity AS force_row_security,
      pg_has_role(current_user,c.relowner,'USAGE') AS owns_table,
      r.rolbypassrls AS role_bypasses_rls,r.rolsuper AS role_superuser,
      has_table_privilege(c.oid,'SELECT') AS can_select,has_table_privilege(c.oid,'INSERT') AS can_insert,
      has_table_privilege(c.oid,'UPDATE') AS can_update,has_table_privilege(c.oid,'DELETE') AS can_delete,
      (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid=c.oid) AS policy_count
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_roles r ON r.rolname=current_user
    WHERE n.nspname='public' AND c.relkind IN ('r','p') AND c.relname=ANY($1::text[])
  `,[[...targetTables]]);
  const byName=new Map(rows.map(row=>[row.table_name,row]));
  return {tables:targetTables.map(table=>{
    const row=byName.get(table);
    if(!row)return {table,state:"MISSING" as const};
    const bypass=row.role_superuser||row.role_bypasses_rls||(row.owns_table&&!row.force_row_security);
    return {table,state:(!row.row_security?"NOT_ENABLED":bypass?"BYPASSED_BY_ROLE":row.policy_count===0?"NO_POLICY":"ENABLED_UNPROVEN") as
      "NOT_ENABLED"|"BYPASSED_BY_ROLE"|"NO_POLICY"|"ENABLED_UNPROVEN",
      policyCount:row.policy_count,access:{select:row.can_select,insert:row.can_insert,update:row.can_update,delete:row.can_delete}};
  })};
}
