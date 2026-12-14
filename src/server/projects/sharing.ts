import { z } from "zod";
import type { AuthPool } from "../auth/identity.js";
import type { ProjectMode } from "./repository.js";

/**
 * Project sharing (Fase 08, ponto 7: "compartilhamento de projetos sem
 * expor o Personal"). A share gives ONE other active user read access to
 * ONE project. The PERSONAL guard is enforced twice: at share time the
 * service refuses a PERSONAL project outright, and every shared read
 * re-checks the project's current mode — if a project is switched to
 * PERSONAL later, existing shares stop exposing it immediately.
 * The owner is resolved by account email; sharing with yourself, with an
 * unknown email or with a disabled account is refused, never guessed.
 */

const email = z.string().trim().toLowerCase().email().max(320);

export type ShareResult =
  | { kind: "SHARED"; share: ProjectShare }
  | { kind: "ALREADY_SHARED"; share: ProjectShare }
  | { kind: "PROJECT_NOT_FOUND" }
  | { kind: "PERSONAL_NOT_SHAREABLE" }
  | { kind: "GRANTEE_NOT_FOUND" }
  | { kind: "SELF_SHARE" };

export interface ProjectShare {
  id: string;
  projectId: string;
  granteeUserId: string;
  granteeEmail: string | null;
  role: "VIEWER";
  createdAt: string;
}

type ShareRow = {
  id: string; project_id: string; grantee_user_id: string; grantee_email: string | null;
  role: "VIEWER"; created_at: Date;
};

const mapShare = (row: ShareRow): ProjectShare => ({
  id: row.id,
  projectId: row.project_id,
  granteeUserId: row.grantee_user_id,
  granteeEmail: row.grantee_email,
  role: row.role,
  createdAt: new Date(row.created_at).toISOString(),
});

export interface SharedProject {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  status: "ACTIVE" | "ARCHIVED";
  mode: ProjectMode;
  version: number;
  ownerEmail: string | null;
}

export function projectSharing(pool: AuthPool, ownerId: string) {
  const owner = z.string().uuid().parse(ownerId);
  return {
    async share(projectId: string, rawEmail: unknown): Promise<ShareResult> {
      const id = z.string().uuid().parse(projectId);
      const target = email.parse(rawEmail);
      const { rows: [project] } = await pool.query<{ mode: ProjectMode }>(
        "SELECT mode FROM projects WHERE user_id=$1 AND id=$2",
        [owner, id],
      );
      if (!project) return { kind: "PROJECT_NOT_FOUND" } as const;
      if (project.mode === "PERSONAL") return { kind: "PERSONAL_NOT_SHAREABLE" } as const;
      const { rows: [grantee] } = await pool.query<{ id: string }>(
        "SELECT id FROM users WHERE lower(email)=$1 AND status='ACTIVE'",
        [target],
      );
      if (!grantee) return { kind: "GRANTEE_NOT_FOUND" } as const;
      if (grantee.id === owner) return { kind: "SELF_SHARE" } as const;
      const { rows: [inserted] } = await pool.query<ShareRow>(
        `INSERT INTO project_shares(user_id,project_id,grantee_user_id,role)
         VALUES($1,$2,$3,'VIEWER')
         ON CONFLICT(project_id,grantee_user_id) DO NOTHING
         RETURNING id,project_id,grantee_user_id,(SELECT email FROM users WHERE id=$3) AS grantee_email,role,created_at`,
        [owner, id, grantee.id],
      );
      if (inserted) return { kind: "SHARED", share: mapShare(inserted) } as const;
      const { rows: [existing] } = await pool.query<ShareRow>(
        `SELECT s.id,s.project_id,s.grantee_user_id,u.email AS grantee_email,s.role,s.created_at
           FROM project_shares s JOIN users u ON u.id=s.grantee_user_id
          WHERE s.user_id=$1 AND s.project_id=$2 AND s.grantee_user_id=$3`,
        [owner, id, grantee.id],
      );
      return { kind: "ALREADY_SHARED", share: mapShare(existing!) } as const;
    },

    async listShares(projectId: string): Promise<ProjectShare[] | null> {
      const id = z.string().uuid().parse(projectId);
      const owned = await pool.query("SELECT id FROM projects WHERE user_id=$1 AND id=$2", [owner, id]);
      if (!owned.rows.length) return null;
      const { rows } = await pool.query<ShareRow>(
        `SELECT s.id,s.project_id,s.grantee_user_id,u.email AS grantee_email,s.role,s.created_at
           FROM project_shares s JOIN users u ON u.id=s.grantee_user_id
          WHERE s.user_id=$1 AND s.project_id=$2 ORDER BY s.created_at`,
        [owner, id],
      );
      return rows.map(mapShare);
    },

    async revoke(projectId: string, shareId: string): Promise<boolean> {
      const id = z.string().uuid().parse(projectId);
      const sid = z.string().uuid().parse(shareId);
      const { rows } = await pool.query(
        "DELETE FROM project_shares WHERE user_id=$1 AND project_id=$2 AND id=$3 RETURNING id",
        [owner, id, sid],
      );
      return rows.length > 0;
    },

    /** Projects shared WITH the caller. PERSONAL is filtered again here:
     *  a project whose mode changed after the share yields nothing. */
    async sharedWithMe(): Promise<SharedProject[]> {
      const { rows } = await pool.query<{
        id: string; name: string; slug: string; description: string | null;
        status: "ACTIVE" | "ARCHIVED"; mode: ProjectMode; version: number; owner_email: string | null;
      }>(
        `SELECT p.id,p.name,p.slug,p.description,p.status,p.mode,p.version,u.email AS owner_email
           FROM project_shares s
           JOIN projects p ON p.user_id=s.user_id AND p.id=s.project_id
           JOIN users u ON u.id=s.user_id
          WHERE s.grantee_user_id=$1 AND p.mode<>'PERSONAL'
          ORDER BY p.slug`,
        [owner],
      );
      return rows.map((r) => ({
        id: r.id, name: r.name, slug: r.slug, description: r.description,
        status: r.status, mode: r.mode, version: r.version, ownerEmail: r.owner_email,
      }));
    },

    /** Read access check used by shared reads: true only while a share
     *  exists AND the project is not PERSONAL. */
    async canView(projectId: string): Promise<boolean> {
      const id = z.string().uuid().parse(projectId);
      const { rows } = await pool.query(
        `SELECT 1 FROM project_shares s
           JOIN projects p ON p.user_id=s.user_id AND p.id=s.project_id
          WHERE s.grantee_user_id=$1 AND s.project_id=$2 AND p.mode<>'PERSONAL'`,
        [owner, id],
      );
      return rows.length > 0;
    },
  };
}
