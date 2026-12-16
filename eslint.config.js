import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**", "db/migrations/**", ".netlify/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["tests/integration/**/*.mjs", "scripts/**/*.mjs", "tests/contracts/release-contract.test.mjs", "workers/netlify-agent-runner/worker.mjs"],
    languageOptions: { globals: globals.node },
  },
  {
    // Service worker do PWA (Fase 08): roda no escopo ServiceWorkerGlobalScope.
    files: ["public/**/*.js"],
    languageOptions: { globals: globals.serviceworker },
  },
  {
    // Fase 05 integrations deliberately strip C0 control characters from
    // untrusted provider text before it can reach chat, memory or exports;
    // the control range in those expressions is the point, not a typo.
    files: ["src/server/integrations/**/*.{ts,tsx}"],
    rules: { "no-control-regex": "off" },
  },
  {
    files: ["src/**/*.{ts,tsx}", "netlify/**/*.ts", "db/**/*.ts", "tests/**/*.ts"],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
);
