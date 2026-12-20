import { defineConfig, loadEnv, type Plugin } from "vite";
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

function versionPublicWorker(): Plugin {
  let output: string;
  return {
    name: "aion-release-cache",
    apply: "build",
    configResolved(config) {
      output=resolve(config.root,config.build.outDir);
    },
    async writeBundle() {
      const path=join(output,"sw.js");
      const source=await readFile(path,"utf8");
      const tag="__AION_RELEASE_CACHE__";
      const parts=source.split(tag);
      // Both the active name and cleanup regex recognize the development token.
      if(parts.length!==3)throw new Error("AION_RELEASE_CACHE_PLACEHOLDER");
      const assets=(await readdir(join(output,"assets"))).sort();
      const marker="/*__AION_BUNDLE_PRECACHE__*/ []";
      const precache=assets.filter(name=>/^[\w.-]+\.(?:js|css|woff2?)$/.test(name)).map(name=>"/assets/"+name);
      if(source.split(marker).length!==2||!precache.some(path=>path.endsWith(".js")))throw new Error("AION_OFFLINE_BUNDLE_PLACEHOLDER");
      const hash=createHash("sha256").update(source).update(await readFile(join(output,"index.html")))
        .update(JSON.stringify(assets)).update(await readFile(join(output,"manifest.webmanifest")))
        .update(await readFile(join(output,"icons","icon.svg"))).digest("hex").slice(0,20);
      // Keep the fallback token in the cleanup regex so production can replace a dev cache safely.
      await writeFile(path,source.replace(tag,hash).replace(marker,JSON.stringify(precache)),"utf8");
    },
  };
}

// Frontend build only. Server code (src/server) is never bundled here:
// no server secret can leak into the browser bundle through this config.
export default defineConfig({
  // Keep built-in Vite flags (e.g. PROD), but do not expose custom env keys.
  envPrefix: [],
  plugins: [{
    name: "aion-no-public-env",
    apply: "build",
    configResolved(config) {
      const keys = Object.keys(loadEnv(config.mode, config.envDir, "VITE_")).sort();
      if (keys.length) throw new Error(`AION_PUBLIC_ENV_FORBIDDEN: ${keys.join(", ")}`);
    },
  }, react(), tailwindcss(), versionPublicWorker()],
  resolve: {
    alias: {
      "@shared": fileURLToPath(new URL("./src/shared", import.meta.url)),
      "@app": fileURLToPath(new URL("./src/app", import.meta.url)),
    },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
  },
});
