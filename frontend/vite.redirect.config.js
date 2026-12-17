import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import appConfig from "./vite.config.js";

export default defineConfig((configEnv) => ({
  ...appConfig(configEnv),
  // Build separately so short-link visits have no shared chunks with the app.
  build: {
    emptyOutDir: false,
    copyPublicDir: false,
    rolldownOptions: {
      input: fileURLToPath(new URL("./redirect.html", import.meta.url)),
      output: {
        entryFileNames: "assets/redirect-shell-[hash].js",
        assetFileNames: "assets/redirect-shell-[hash][extname]",
      },
    },
  },
}));
