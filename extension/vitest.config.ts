import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "ui",
          environment: "jsdom",
          include: [
            "tests/performance-dashboard.test.ts",
            "tests/dashboard-integration.test.ts",
            "tests/performance-regression.test.ts",
            "tests/ai-assistant.test.ts",
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "unit",
          environment: "node",
          include: ["tests/**/*.test.ts"],
          exclude: [
            "tests/performance-dashboard.test.ts",
            "tests/dashboard-integration.test.ts",
            "tests/performance-regression.test.ts",
            "tests/ai-assistant.test.ts",
          ],
        },
      },
    ],
  },
});
