import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    pool: "threads",
    ...(process.env.CI ? {} : { maxWorkers: 4 }),
  },
});
