import { defineConfig } from "@rsbuild/core";

/** `scripts/dev.ts` points Electron at this port, so the server must never move to another one. */
export const DEV_SERVER_PORT = 5173;

export default defineConfig({
  server: { port: DEV_SERVER_PORT, strictPort: true },
  environments: {
    main: {
      source: {
        entry: { index: "./src/renderer/index.ts" },
        tsconfigPath: "./src/renderer/tsconfig.json",
      },
      html: {
        template: "./src/renderer/index.html",
      },
    },
    settings: {
      source: {
        entry: { settings: "./src/renderer/settings/index.ts" },
        tsconfigPath: "./src/renderer/tsconfig.json",
      },
      html: {
        template: "./src/renderer/settings/index.html",
      },
    },
    alert: {
      source: {
        entry: { alert: "./src/renderer/alert/index.ts" },
        tsconfigPath: "./src/renderer/tsconfig.json",
      },
      html: {
        template: "./src/renderer/alert/index.html",
      },
    },
  },
  output: {
    distPath: { root: "./lib/renderer" },
    assetPrefix: "./",
    target: "web",
  },
  tools: {
    bundlerChain(chain) {
      chain.target("electron-renderer");
    },
    rspack(config) {
      // electron-renderer sets global["webpackHotUpdate..."] which breaks in browser
      // Patch globalObject so HMR runtime uses globalThis instead
      if (config.output) {
        config.output.globalObject = "globalThis";
      } else {
        config.output = { globalObject: "globalThis" };
      }
      return config;
    },
  },
  performance: {
    chunkSplit: { strategy: "all-in-one" },
    removeConsole: ["log", "debug", "info", "warn", "error", "trace", "table", "dir", "group", "groupEnd", "time", "timeEnd", "count", "assert"],
  },
});
