/** Operator-only recovery projection. Inventory/capsule verification is not
 * permission to dispatch. Keep unresolved financial evidence visible even
 * when a recovered operation is already terminal or its parent is missing. */
export const quarantinePendingReviewSql = `
  CREATE VIEW quarantine.pending_review AS
  SELECT o.id,o.status,r.id AS reservation_id,r.status AS reservation_status
  FROM recovered.operations o
  FULL JOIN recovered.budget_reservations r
    ON r.operation_id=o.id AND r.user_id=o.user_id
  WHERE o.status IN ('UNCERTAIN','DISPATCHING')
    OR r.status IN ('HELD','UNCERTAIN')
`;

export async function issueQuarantineReceipt(db:{query(sql:string,params?:unknown[]):Promise<{rows:unknown[]}>},digest:string){
     await db.query("CREATE TABLE quarantine.verified(plan_hash text PRIMARY KEY,verified_at timestamptz NOT NULL,dispatch_enabled boolean NOT NULL CHECK(dispatch_enabled=false),pending_review_count bigint NOT NULL,revocations_sha256 text NOT NULL)");
     const verified=await db.query(`INSERT INTO quarantine.verified
       SELECT plan_hash,clock_timestamp() AS verified_at,dispatch_enabled,
         (SELECT count(*) FROM quarantine.pending_review) AS pending_review_count,
         (SELECT sha256 FROM quarantine.memory_revocations) AS revocations_sha256
       FROM quarantine.receipt WHERE dispatch_enabled=false AND plan_hash=$1 RETURNING plan_hash`,[digest]);
     if(verified.rows.length!==1)throw Error("QUARANTINE_RECEIPT_MISMATCH");
}
