import { resolve } from "node:path";
import { defineConfig } from "vite";
import { nitro } from "nitro/vite";
import tailwindcss from "@tailwindcss/vite";

const appRoot = resolve(import.meta.dirname!);

export default defineConfig({
  resolve: {
    alias: {
      "@app": appRoot,
    },
  },
  oxc: {
    jsx: {
      runtime: "automatic",
      importSource: "preact",
    },
  },
  plugins: [
    tailwindcss(),
    nitro({
      serverDir: "server",
      experimental: {
        vite: {
          assetsImport: true,
        },
      },
    }),
  ],
  environments: {
    client: {
      build: {
        manifest: true,
        rolldownOptions: {
          input: resolve(appRoot, "src/entry-client.tsx"),
        },
      },
    },
    ssr: {
      consumer: "server",
      build: {
        rolldownOptions: {
          input: resolve(appRoot, "src/entry-server.tsx"),
        },
      },
    },
  },
});
