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
