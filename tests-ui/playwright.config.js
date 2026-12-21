// UI tests drive the real app in headless Chrome (channel: "chrome" — uses the
// machine's installed Chrome, so no browser download is needed locally or in CI).
// The webServer runs app.py against a throwaway library seeded in global-setup.js.
const { defineConfig } = require("@playwright/test");
const path = require("path");

const LIB = path.join(__dirname, ".tmp-library");

module.exports = defineConfig({
  testDir: __dirname,
  testMatch: "**/*.spec.js",
  timeout: 30000,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  globalSetup: require.resolve("./global-setup.js"),
  use: {
    baseURL: "http://127.0.0.1:8790",
    channel: "chrome",
    headless: true,
    viewport: { width: 1440, height: 900 },
  },
  webServer: {
    command: "python3 ../app.py",
    cwd: __dirname,
    port: 8790,
    reuseExistingServer: false,
    env: { HTML_ORG_LIBRARY: LIB, PORT: "8790", HTML_ORG_NO_OPEN: "1" },
  },
});
