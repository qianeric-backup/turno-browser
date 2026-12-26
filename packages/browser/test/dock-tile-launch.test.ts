import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createEngine } from "../src/engine.js";
import { addIdentity } from "../src/identities.js";
import { identityDir } from "../src/ids.js";
import { loginIdentity } from "../src/login.js";
import { writeIdentitySettings } from "../src/settings.js";
import * as api from "../src/upstream.js";
import { windowColorOf } from "../src/window-color.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/** Both launches get a Chrome that is not there and stop right after the Dock tile call. */
const dock = vi.hoisted(() =>
  vi.fn(async (_open: () => Promise<unknown>, _rgb: number, _log: (line: string) => void) => {}),
);
const chrome = vi.hoisted(() => ({ connected: true }));
vi.mock("../src/dock-tile.js", () => ({ setDockTile: dock }));
vi.mock("../src/startup-tab.js", () => ({ replaceStartupTab: async () => {} }));
vi.mock("../src/permissions.js", async (original) => ({
  ...(await original<object>()),
  applyPermissions: async () => {
    throw new Error("stop here");
  },
}));
const context = () => ({
  close: async () => {},
  pages: () => [],
  on: () => {},
  browser: () =>
    chrome.connected
      ? { close: async () => {}, version: () => "157.0.0.0", newBrowserCDPSession: async () => ({}) }
      : null,
});
vi.mock("patchright-core", async (original) => ({
  ...(await original<object>()),
  chromium: { launchPersistentContext: async () => context() },
}));

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  dock.mockClear();
  chrome.connected = true;
});
afterEach(() => {
  vi.restoreAllMocks();
  sb.cleanup();
});

it("the login window and the agent's Chrome set the Dock tile in the color the window shows, and only with a window", async () => {
  for (const id of ["work", "home"]) {
    addIdentity(id, sb.env);
    writeIdentitySettings(id, { windowColor: true, userAgent: false }, sb.env);
  }
  await expect(loginIdentity("work", { env: sb.env })).rejects.toThrow("stop here");
  expect(dock).toHaveBeenCalledExactlyOnceWith(
    expect.any(Function),
    windowColorOf("work").userColor & 0xffffff,
    expect.any(Function),
  );

  vi.spyOn(api.playwright().chromium, "launchPersistentContext").mockImplementation(async () => context() as never);
  const config: api.McpConfig = {
    server: {},
    browser: {
      browserName: "chromium",
      isolated: false,
      userDataDir: identityDir("home", sb.env),
      launchOptions: { channel: "chrome" },
    },
  };
  const launch = () =>
    createEngine(config).launch({
      config,
      clientInfo: { cwd: sb.home, clientName: "test" },
      cliOptions: {},
      title: "test",
      identity: { id: "home", env: sb.env },
    });
  dock.mockClear();
  await expect(launch()).rejects.toThrow("stop here");
  expect(dock).toHaveBeenCalledExactlyOnceWith(
    expect.any(Function),
    windowColorOf("home").userColor & 0xffffff,
    expect.any(Function),
  );
  // A headless Chrome has no tile to set.
  config.browser.launchOptions = { channel: "chrome", headless: true };
  dock.mockClear();
  await expect(launch()).rejects.toThrow("stop here");
  expect(dock).not.toHaveBeenCalled();
  config.browser.launchOptions = { channel: "chrome" };
  // With the setting off, no tile.
  writeIdentitySettings("home", { windowColor: null }, sb.env);
  dock.mockClear();
  await expect(launch()).rejects.toThrow("stop here");
  expect(dock).not.toHaveBeenCalled();
});

it("the tile follows the window: a person's theme color or a sign-in keeps Chrome's tile", async () => {
  addIdentity("home", sb.env);
  writeIdentitySettings("home", { windowColor: true, userAgent: false }, sb.env);
  vi.spyOn(api.playwright().chromium, "launchPersistentContext").mockImplementation(async () => context() as never);
  const config: api.McpConfig = {
    server: {},
    browser: {
      browserName: "chromium",
      isolated: false,
      userDataDir: identityDir("home", sb.env),
      launchOptions: { channel: "chrome" },
    },
  };
  const prefs = join(identityDir("home", sb.env), "Default", "Preferences");
  mkdirSync(dirname(prefs), { recursive: true });
  for (const theirs of [
    { browser: { theme: { user_color2: -5 } }, extensions: { theme: { id: "user_color_theme_id" } } },
    { google: { services: { account_id: "1234" } } },
  ]) {
    writeFileSync(prefs, JSON.stringify(theirs));
    await expect(
      createEngine(config).launch({
        config,
        clientInfo: { cwd: sb.home, clientName: "test" },
        cliOptions: {},
        title: "test",
        identity: { id: "home", env: sb.env },
      }),
    ).rejects.toThrow("stop here");
  }
  expect(dock).not.toHaveBeenCalled();
});

it("the login window with no browser connection says so in the line the tile would write", async () => {
  addIdentity("work", sb.env);
  writeIdentitySettings("work", { windowColor: true }, sb.env);
  chrome.connected = false;
  await expect(loginIdentity("work", { env: sb.env })).rejects.toThrow("stop here");
  const open = dock.mock.calls[0]?.[0];
  await expect(open?.()).rejects.toThrow("no browser connection");
});
