import { defineConfig } from "@playwright/test"

const port = 3107

// Runs against the production build, so build first (`npm run test:e2e` does).
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : 4,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://localhost:${port}`,
    viewport: { width: 1000, height: 800 },
    // Starts paused with the clock at exactly 0, so two renders of the same
    // composition can be compared pixel by pixel
    contextOptions: { reducedMotion: "reduce" },
    trace: "retain-on-failure",
    launchOptions: {
      // Software WebGL: same pixels on a laptop and on a CI runner with no GPU
      args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
    },
  },
  webServer: {
    command: `npx next start -p ${port}`,
    url: `http://localhost:${port}`,
    // A leftover server would answer with an older build
    reuseExistingServer: false,
  },
})
