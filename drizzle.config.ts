import { defineConfig } from "drizzle-kit";

// Schema source of truth: db/schema.ts. Migrations are generated into
// db/migrations/ (blueprint 20.6 convention) and are versioned, single-run
// under the migration journal — never `db:push` against a real database.
//
// Fase 00 finding (docs/homologation.md): Netlify Database auto-applies
// migrations from netlify/database/migrations/ at deploy time and its
// Drizzle adapter (drizzle-orm/netlify-db) currently ships only on the
// drizzle-orm @beta line. Wiring this output directory to the deploy-time
// migration path is a homologation item for the first published deploy.
export default defineConfig({
  dialect: "postgresql",
  schema: "./db/schema.ts",
  out: "./db/migrations",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "postgres://invalid:invalid@localhost:5432/invalid",
  },
  strict: false,
  verbose: true,
});
