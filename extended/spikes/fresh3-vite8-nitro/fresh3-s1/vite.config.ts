import { resolve } from "node:path";
import { defineConfig } from "vite";
import { fresh } from "fresh/vite";
import tailwindcss from "@tailwindcss/vite";

const appRoot = resolve(import.meta.dirname!);

export default defineConfig({
  resolve: {
    alias: {
      "@app": appRoot,
    },
  },
  plugins: [fresh(), tailwindcss()],
});
