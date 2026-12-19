import { z } from "zod";

const limit = 5;
const id = z.number().int().positive().safe();
const repoName = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,38}\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/;
const installations = z.object({
  total_count: z.number().int().nonnegative(),
  installations: z.array(z.object({
    id, app_slug: z.string(), suspended_at: z.string().nullable(),
    account: z.object({login: z.string()}).nullable(),
    permissions: z.object({contents: z.string().optional()}),
  })).max(100),
});
const repositories = z.object({
  total_count: z.number().int().nonnegative(),
  repositories: z.array(z.object({
    full_name: z.string(),
    permissions: z.object({push: z.boolean().optional()}).optional(),
  })).max(100),
});

/** Read-only: the App's installation and the linked user's repository
 * access must BOTH allow writing. GitHub still enforces branch rules. */
export async function linkedMainWriteAllowed(
  repo: string, appSlug: string, read: (path: string) => Promise<unknown>,
): Promise<boolean> {
  if (!repoName.test(repo) || !/^[-a-z0-9]{1,100}$/.test(appSlug)) return false;
  const full = repo.toLowerCase(), owner = full.split("/")[0];
  for (let i = 1; i <= limit; i++) {
    const parsed = installations.safeParse(await read("/user/installations?per_page=100&page="+i));
    if (!parsed.success) return false;
    for (const item of parsed.data.installations) {
      if (item.app_slug !== appSlug || item.suspended_at !== null || item.account?.login.toLowerCase() !== owner ||
        item.permissions.contents !== "write") continue;
      for (let j = 1; j <= limit; j++) {
        const page = repositories.safeParse(await read(`/user/installations/${item.id}/repositories?per_page=100&page=${j}`));
        if (!page.success) return false;
        if (page.data.repositories.some(r => r.full_name.toLowerCase() === full && r.permissions?.push === true)) return true;
        if (j*100 >= page.data.total_count || !page.data.repositories.length) break;
      }
    }
    if (i*100 >= parsed.data.total_count || !parsed.data.installations.length) break;
  }
  return false;
}
