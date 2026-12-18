import { build, defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "path";
import { fileURLToPath } from "url";

const root = fileURLToPath(new URL(".", import.meta.url));

function buildContentScriptIife(entryPath: string, globalName: string, outFileName: string) {
  return build({
    configFile: false,
    plugins: [],
    logLevel: "silent",
    build: {
      outDir: resolve(root, "dist"),
      emptyOutDir: false,
      lib: {
        entry: resolve(root, entryPath),
        name: globalName,
        formats: ["iife"],
        fileName: () => outFileName
      }
    }
  });
}

function buildContentScriptsIife(): Plugin {
  return {
    name: "devlens-content-scripts-iife",
    apply: "build",
    async closeBundle() {
      await buildContentScriptIife(
        "src/content/error-listener.ts",
        "DevLensErrorListener",
        "error-listener.js"
      );
    }
  };
}

export default defineConfig({
  plugins: [react(), buildContentScriptsIife()],
  base: "./",

  build: {
    outDir: "dist",
    emptyOutDir: true,

    rolldownOptions: {
      input: {
        dashboard: resolve(root, "index.html"),
        devtools: resolve(root, "devtools.html"),
        background: resolve(
          root,
          "src/background/service-worker.ts"
        )
      },

      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]"
      }
    }
  }
});