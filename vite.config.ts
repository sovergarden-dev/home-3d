// @lovable.dev/vite-tanstack-config already includes the following — do NOT add them manually
// or the app will break with duplicate plugins:
//   - TanStack devtools (dev-only, first), tanstackStart, viteReact, tailwindcss, tsConfigPaths,
//     nitro (build-only using cloudflare as a default target), VITE_* env injection, @ path alias,
//     React/TanStack dedupe, error logger plugins, and sandbox detection (port/host/strictPort).
// You can pass additional config via defineConfig({ vite: { ... }, etc... }) if needed.
import { defineConfig } from "@lovable.dev/vite-tanstack-config";
import { resolveBuildSha } from "./build/identity";
import { homeStreetsPlugin } from "./build/homeStreetsPlugin";

export default defineConfig({
  vite: {
    worker: { plugins: () => [homeStreetsPlugin()] },
    server: {
      warmup: {
        clientFiles: [
          "./src/routes/index.tsx",
          "./src/engine/demoScene.ts",
          "./src/engine/life/simulation.ts",
          "./src/engine/world/buildWorldMeshes.ts",
          "./src/engine/world/streetStyling.ts",
          "./src/world/homeNeighborhood.ts",
          "./src/world/enrichment/planUrbanInfill.ts",
        ],
      },
    },
    define: {
      "import.meta.env.VITE_BUILD_SHA": JSON.stringify(
        resolveBuildSha(process.env["VITE_BUILD_SHA"]),
      ),
    },
    build: {
      manifest: true,
      assetsInlineLimit: (filePath) =>
        /[\\/]icon-(192|512)\.png$/.test(filePath) ? false : undefined,
    },
  },
  tanstackStart: {
    // Redirect TanStack Start's bundled server entry to src/server.ts (our SSR error wrapper).
    // nitro/vite builds from this
    server: { entry: "server" },
  },
});
