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
    files: ["tests/integration/**/*.mjs"],
    languageOptions: { globals: globals.node },
  },
  {
    // Service worker do PWA (Fase 08): roda no escopo ServiceWorkerGlobalScope.
    files: ["public/**/*.js"],
    languageOptions: { globals: globals.serviceworker },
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
