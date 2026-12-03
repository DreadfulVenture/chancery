import { defineConfig } from "drizzle-kit";

// The watcher projection's migration config: the schema module and the
// migrations folder the generated SQL lands in, which ships with the
// built package (package.nix) and runs at the daemon's boot
// (projection.ts). Dev-time only — the runtime never reads this file.
export default defineConfig({
  dialect: "sqlite",
  schema: "./forgejo/projection/schema.ts",
  out: "./forgejo/projection/migrations",
});
