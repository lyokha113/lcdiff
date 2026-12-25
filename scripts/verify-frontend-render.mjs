#!/usr/bin/env node
import { spawn } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const port = Number(process.env.LCDIFF_FRONTEND_RENDER_PORT ?? 5174);
const url = `http://127.0.0.1:${port}`;

async function disableAnimations(page) {
  await page.addStyleTag({
    content: `
      *, *::before, *::after {
        animation: none !important;
        transition: none !important;
      }
    `,
  });
}

async function assertViewportFits(page, width, height, label) {
  await page.setViewportSize({ width, height });
  const metrics = await page.evaluate(() => ({
    bodyWidth: document.body.scrollWidth,
    viewportWidth: document.documentElement.clientWidth,
  }));
  if (metrics.bodyWidth > metrics.viewportWidth + 1) {
    throw new Error(`${label} has horizontal overflow: body=${metrics.bodyWidth}, viewport=${metrics.viewportWidth}`);
  }

  const canvas = page.getByRole("region", { name: "Workspace canvas" });
  await canvas.waitFor({ timeout: 5_000 });
  const box = await canvas.boundingBox();
  if (!box || box.height < 120 || box.y >= height) {
    throw new Error(`${label} hides the workspace canvas at ${width}x${height}`);
  }
}

function formatBox(box) {
  return JSON.stringify({
    x: Math.round(box.x * 100) / 100,
    y: Math.round(box.y * 100) / 100,
    width: Math.round(box.width * 100) / 100,
    height: Math.round(box.height * 100) / 100,
  });
}

function boxesOverlap(a, b, tolerance = 1) {
  return !(
    a.x + a.width <= b.x + tolerance ||
    b.x + b.width <= a.x + tolerance ||
    a.y + a.height <= b.y + tolerance ||
    b.y + b.height <= a.y + tolerance
  );
}

function colorAlpha(color) {
  const rgbaMatch = color.match(/rgba?\([^)]*,\s*([0-9.]+)\s*\)$/);
  if (rgbaMatch && color.startsWith("rgba")) return Number(rgbaMatch[1]);
  const slashAlphaMatch = color.match(/\/\s*([0-9.]+)\s*\)$/);
  if (slashAlphaMatch) return Number(slashAlphaMatch[1]);
  return 1;
}

function relativeLuminance(color) {
  const channels = color.match(/\d+(?:\.\d+)?/g)?.slice(0, 3).map(Number);
  if (!channels || channels.length !== 3) throw new Error(`unparseable color: ${color}`);
  return channels
    .map((channel) => channel / 255)
    .map((channel) => channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4)
    .reduce((total, channel, index) => total + channel * [0.2126, 0.7152, 0.0722][index], 0);
}

function contrastRatio(first, second) {
  const [lighter, darker] = [relativeLuminance(first), relativeLuminance(second)].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

async function assertSplashTheme(page, pattern, screenshotPath) {
  await page.getByRole("main", { name: "Start LCDiff" }).waitFor({ timeout: 5_000 });
  await page.waitForFunction(
    (expectedPattern) => document.documentElement.dataset.effectiveColorPattern === expectedPattern,
    pattern,
    { timeout: 5_000 },
  );
  await page.screenshot({ path: screenshotPath, fullPage: true });

  const theme = await page.evaluate(() => {
    const resolveRootToken = (token) => {
      const probe = document.createElement("span");
      probe.style.color = `var(${token})`;
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    };
    const launch = document.querySelector(".launch");
    const recent = document.querySelector(".launch-recent");
    const title = document.querySelector(".launch h1");
    const intro = document.querySelector(".launch__intro");
    if (!launch || !recent || !title || !intro) throw new Error("startup splash theme targets are unavailable");
    const launchStyle = getComputedStyle(launch);
    const recentStyle = getComputedStyle(recent);
    const badges = Object.fromEntries([...document.querySelectorAll(".launch-history__mode")].map((badge) => {
      const style = getComputedStyle(badge);
      return [badge.getAttribute("data-mode"), {
        background: style.backgroundColor,
        foreground: style.color,
      }];
    }));
    return {
      actual: {
        canvas: launchStyle.backgroundColor,
        surface: recentStyle.backgroundColor,
        text: getComputedStyle(title).color,
        muted: getComputedStyle(intro).color,
        line: recentStyle.borderTopColor,
        badges,
      },
      expected: {
        canvas: resolveRootToken("--ink-0"),
        surface: resolveRootToken("--ink-1"),
        text: resolveRootToken("--text-0"),
        muted: resolveRootToken("--text-1"),
        line: resolveRootToken("--line"),
        badges: {
          compare: { background: resolveRootToken("--status-diff-bg"), foreground: resolveRootToken("--status-diff-text") },
          single: { background: resolveRootToken("--status-meta-bg"), foreground: resolveRootToken("--status-meta-text") },
          text: { background: resolveRootToken("--status-left-bg"), foreground: resolveRootToken("--status-left-text") },
        },
      },
    };
  });

  const failures = [];
  for (const key of ["canvas", "surface", "text", "muted", "line"]) {
    if (theme.actual[key] !== theme.expected[key]) {
      failures.push(`startup ${pattern} ${key} does not follow root semantic token: actual=${theme.actual[key]}, expected=${theme.expected[key]}`);
    }
  }
  for (const mode of ["compare", "single", "text"]) {
    const actualBadge = theme.actual.badges[mode];
    const expectedBadge = theme.expected.badges[mode];
    if (!actualBadge || actualBadge.background !== expectedBadge.background || actualBadge.foreground !== expectedBadge.foreground) {
      failures.push(`startup ${pattern} ${mode} badge does not follow root semantic tokens: actual=${JSON.stringify(actualBadge)}, expected=${JSON.stringify(expectedBadge)}`);
    }
  }
  for (const [surface, color] of [["canvas", theme.actual.canvas], ["surface", theme.actual.surface]]) {
    const contrast = contrastRatio(theme.actual.muted, color);
    if (contrast < 4.5) {
      failures.push(`startup ${pattern} muted text contrast is below AA on ${surface}: ${contrast.toFixed(2)}`);
    }
  }
  return { actual: theme.actual, failures };
}

async function assertBoxInside(containerLocator, childLocator, label, tolerance = 1) {
  const [containerBox, childBox] = await Promise.all([
    containerLocator.boundingBox(),
    childLocator.boundingBox(),
  ]);
  if (!containerBox || !childBox) {
    throw new Error(`${label} geometry is unavailable`);
  }
  if (
    childBox.x < containerBox.x - tolerance ||
    childBox.y < containerBox.y - tolerance ||
    childBox.x + childBox.width > containerBox.x + containerBox.width + tolerance ||
    childBox.y + childBox.height > containerBox.y + containerBox.height + tolerance
  ) {
    throw new Error(`${label} escaped container: child=${formatBox(childBox)}, container=${formatBox(containerBox)}`);
  }
  return { containerBox, childBox };
}

function waitForServer() {
  const deadline = Date.now() + 20_000;
  return new Promise((resolve, reject) => {
    const poll = () => {
      const request = http.get(url, (response) => {
        response.resume();
        resolve();
      });
      request.on("error", () => {
        if (Date.now() > deadline) {
          reject(new Error(`frontend server did not start at ${url}`));
        } else {
          setTimeout(poll, 250);
        }
      });
      request.setTimeout(1_000, () => {
        request.destroy();
      });
    };
    poll();
  });
}

// Started without npm: Node refuses to spawn `npm.cmd`, and killing npm on
// Windows would leave the server running.
const server = spawn(
  process.execPath,
  [
    fileURLToPath(new URL("../node_modules/vite/bin/vite.js", import.meta.url)),
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
);

const serverOutput = [];
server.stdout.on("data", (chunk) => serverOutput.push(chunk.toString()));
server.stderr.on("data", (chunk) => serverOutput.push(chunk.toString()));

try {
  await waitForServer();
  var browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const messages = [];
  page.on("console", (message) => {
    if (!["debug", "info"].includes(message.type())) {
      messages.push(`${message.type()}: ${message.text()}`);
    }
  });
  page.on("pageerror", (error) => {
    messages.push(`pageerror: ${error.stack || error.message}`);
  });
  await page.addInitScript(() => {
    const openedAt = Date.now();
    let nextCallback = 1;
    const callbacks = new Map();
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener: (_event, id) => callbacks.delete(id),
    };
    window.__TAURI_INTERNALS__ = {
      metadata: {
        currentWindow: { label: "main" },
        currentWebview: { label: "main" },
      },
      callbacks,
      transformCallback(callback) {
        const id = nextCallback++;
        callbacks.set(id, callback);
        return id;
      },
      unregisterCallback(id) {
        callbacks.delete(id);
      },
      runCallback(id, payload) {
        callbacks.get(id)?.(payload);
      },
      async invoke(cmd) {
        if (cmd === "plugin:event|listen") return nextCallback++;
        if (cmd === "plugin:event|unlisten") return undefined;
        if (cmd === "plugin:updater|check") return null;
        if (cmd === "plugin:opener|open_url") return undefined;
        if (cmd === "plugin:process|restart") return undefined;
        if (cmd === "platform_hints") return {};
        if (cmd === "set_engine") return undefined;
        if (cmd === "list_system_fonts") {
          return [
            { family: "A Very Long Installed Developer Font Family Name That Should Truncate Safely", monospaceLikely: true },
            { family: "JetBrains Mono Variable", monospaceLikely: true },
            { family: "Inter", monospaceLikely: false },
          ];
        }
        throw new Error(`unexpected startup render command: ${cmd}`);
      },
    };
    localStorage.setItem("lcdiff.history", JSON.stringify([
      { id: "render-1", mode: "compare", paths: ["/fixtures/left.jar", "/fixtures/right.jar"], openedAt },
      { id: "render-2", mode: "single", paths: ["/fixtures/view.jar"], openedAt: openedAt - 60_000 },
      { id: "render-3", mode: "text", paths: ["/fixtures/third.txt"], openedAt: openedAt - 120_000 },
      { id: "render-4", mode: "single", paths: ["/fixtures/fourth.jar"], openedAt: openedAt - 180_000 },
      { id: "render-5", mode: "single", paths: ["/fixtures/fifth.jar"], openedAt: openedAt - 240_000 },
      { id: "render-6", mode: "single", paths: ["/fixtures/sixth.jar"], openedAt: openedAt - 300_000 },
    ]));
    if (!localStorage.getItem("lcdiff.uiPreferences.v1")) {
      localStorage.setItem("lcdiff.uiPreferences.v1", JSON.stringify({
        appearance: { colorPattern: "light" },
        misc: { updates: { autoCheck: false } },
      }));
    }
  });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await disableAnimations(page);
  const lightSplash = await assertSplashTheme(page, "light", "/tmp/lcdiff-splash-light.png");
  await page.evaluate(() => {
    localStorage.setItem("lcdiff.uiPreferences.v1", JSON.stringify({
      appearance: { colorPattern: "dark" },
      misc: { updates: { autoCheck: false } },
    }));
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await disableAnimations(page);
  const darkSplash = await assertSplashTheme(page, "dark", "/tmp/lcdiff-splash-dark.png");
  if (lightSplash.failures.length > 0 || darkSplash.failures.length > 0) {
    throw new Error([...lightSplash.failures, ...darkSplash.failures].join("\n"));
  }
  if (lightSplash.actual.canvas === darkSplash.actual.canvas || lightSplash.actual.surface === darkSplash.actual.surface || lightSplash.actual.text === darkSplash.actual.text) {
    throw new Error(`startup Light and Dark themes are not materially different: light=${JSON.stringify(lightSplash.actual)}, dark=${JSON.stringify(darkSplash.actual)}`);
  }
  await page.evaluate(() => {
    localStorage.setItem("lcdiff.uiPreferences.v1", JSON.stringify({
      appearance: { colorPattern: "light" },
      misc: { updates: { autoCheck: false } },
    }));
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await disableAnimations(page);
  await page.getByRole("main", { name: "Start LCDiff" }).waitFor({ timeout: 5_000 });
  await page.getByRole("button", { name: "Open Compare mode" }).waitFor({ timeout: 5_000 });
  await page.getByRole("button", { name: "Open View mode" }).waitFor({ timeout: 5_000 });
  await page.getByRole("button", { name: "Open Text mode" }).waitFor({ timeout: 5_000 });
  await page.locator(".launch-recent").waitFor({ timeout: 5_000 });
  const recentPanel = page.locator(".launch-recent");
  const newTaskPanel = page.locator(".launch-new-task");
  const [wideRecentBox, wideNewTaskBox] = await Promise.all([
    recentPanel.boundingBox(),
    newTaskPanel.boundingBox(),
  ]);
  if (!wideRecentBox || !wideNewTaskBox) {
    throw new Error("resume-first splash geometry is unavailable");
  }
  if (wideRecentBox.width <= wideNewTaskBox.width * 2) {
    throw new Error(
      `recent history is not dominant: recent=${formatBox(wideRecentBox)}, newTask=${formatBox(wideNewTaskBox)}`,
    );
  }

  await page.setViewportSize({ width: 700, height: 900 });
  const narrowMetrics = await page.evaluate(() => ({
    bodyWidth: document.body.scrollWidth,
    viewportWidth: document.documentElement.clientWidth,
  }));
  const [narrowRecentBox, narrowNewTaskBox] = await Promise.all([
    recentPanel.boundingBox(),
    newTaskPanel.boundingBox(),
  ]);
  if (narrowMetrics.bodyWidth > narrowMetrics.viewportWidth + 1) {
    throw new Error(
      `resume-first splash overflows horizontally: body=${narrowMetrics.bodyWidth}, viewport=${narrowMetrics.viewportWidth}`,
    );
  }
  if (
    !narrowRecentBox ||
    !narrowNewTaskBox ||
    narrowRecentBox.y >= narrowNewTaskBox.y
  ) {
    throw new Error("recent history does not precede new-task actions at narrow width");
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  if (await page.getByRole("button", { name: /reopen/i }).count() !== 5) {
    throw new Error("startup did not render exactly five collapsed history rows");
  }
  const [historyScrollportBox, fifthHistoryRowBox, mutedContrast] = await Promise.all([
    page.locator(".launch-history").boundingBox(),
    page.getByRole("button", { name: /reopen/i }).nth(4).boundingBox(),
    page.locator(".launch").evaluate((launch) => {
      const muted = getComputedStyle(launch.querySelector(".launch__intro")).color;
      return {
        canvas: [muted, getComputedStyle(launch).backgroundColor],
        surface: [muted, getComputedStyle(launch.querySelector(".launch-recent")).backgroundColor],
      };
    }),
  ]);
  const splashFailures = [];
  if (!historyScrollportBox || !fifthHistoryRowBox) {
    splashFailures.push("collapsed history geometry is unavailable");
  } else {
    if (
      fifthHistoryRowBox.y < historyScrollportBox.y - 1 ||
      fifthHistoryRowBox.y + fifthHistoryRowBox.height > historyScrollportBox.y + historyScrollportBox.height + 1
    ) {
      splashFailures.push(
        `fifth collapsed history row is not fully visible in its scrollport: row=${formatBox(fifthHistoryRowBox)}, scrollport=${formatBox(historyScrollportBox)}`,
      );
    }
    if (fifthHistoryRowBox.y < -1 || fifthHistoryRowBox.y + fifthHistoryRowBox.height > 721) {
      splashFailures.push(
        `fifth collapsed history row is not fully visible in the 1280x720 viewport: row=${formatBox(fifthHistoryRowBox)}`,
      );
    }
  }
  const renderedMutedContrast = {
    canvas: contrastRatio(...mutedContrast.canvas),
    surface: contrastRatio(...mutedContrast.surface),
  };
  if (renderedMutedContrast.canvas < 4.5 || renderedMutedContrast.surface < 4.5) {
    splashFailures.push(
      `launch muted contrast is below AA: canvas=${renderedMutedContrast.canvas.toFixed(2)}, surface=${renderedMutedContrast.surface.toFixed(2)}`,
    );
  }
  if (splashFailures.length > 0) {
    throw new Error(splashFailures.join("\n"));
  }
  await page.getByRole("button", { name: "View all history" }).click();
  if (await page.getByRole("button", { name: /reopen/i }).count() !== 6) {
    throw new Error("startup history did not expand to the stored list");
  }
  await page.getByRole("button", { name: "Open Compare mode" }).click();
  await page.locator("text=Nothing to compare yet").waitFor({ timeout: 5_000 });
  if (await page.locator(".source-slot__identity").count() !== 0) {
    throw new Error("source rail still renders visual Left/Right identity labels");
  }
  const commandKey = process.platform === "darwin" ? "Meta" : "Control";
  const searchInput = page.getByPlaceholder("Search paths, text, constants");
  await searchInput.waitFor({ state: "detached", timeout: 5_000 });
  await page.keyboard.press(`${commandKey}+F`);
  await searchInput.waitFor({ timeout: 5_000 });
  await page.keyboard.press(`${commandKey}+F`);
  await searchInput.waitFor({ state: "detached", timeout: 5_000 });
  await page.keyboard.press(`${commandKey}+Comma`);
  const preferencesDrawer = page.getByRole("dialog", { name: "Preferences" });
  await preferencesDrawer.waitFor({ timeout: 5_000 });
  const preferencesBody = preferencesDrawer.locator(":scope > .preferences-body");
  await preferencesBody.waitFor({ timeout: 5_000 });
  const preferencesHeaderBox = await preferencesDrawer.locator(":scope > .preferences-header").boundingBox();
  const preferencesBodyBox = await preferencesBody.boundingBox();
  if (!preferencesHeaderBox || !preferencesBodyBox || preferencesHeaderBox.height > 90) {
    throw new Error("preferences header is missing or still vertically stretched");
  }
  if (preferencesBodyBox.y > preferencesHeaderBox.y + preferencesHeaderBox.height + 24) {
    throw new Error("preferences body is separated from its header by an excessive gap");
  }
  await preferencesDrawer.getByRole("button", { name: "Appearance" }).waitFor({ timeout: 5_000 });
  await preferencesDrawer.getByRole("button", { name: "Editor" }).waitFor({ timeout: 5_000 });
  await preferencesDrawer.getByRole("button", { name: "Misc" }).waitFor({ timeout: 5_000 });
  if ((await preferencesDrawer.getByRole("button", { name: "Typography" }).count()) !== 0) {
    throw new Error("preferences still exposes top-level Typography");
  }
  await preferencesDrawer.getByRole("button", { name: "Appearance" }).click();
  const appearanceGroup = preferencesDrawer.getByRole("region", { name: "Appearance preferences" });
  await appearanceGroup.waitFor({ timeout: 5_000 });
  const lightPreferencesState = await page.evaluate(() => {
    const rootStyle = getComputedStyle(document.documentElement);
    const shell = document.querySelector(".app-shell");
    const drawer = document.querySelector(".config-drawer.open");
    const outlineButtons = [...document.querySelectorAll(".preference-choice[data-variant='outline']")];
    const navButtons = [...document.querySelectorAll(".preferences-nav button")];
    const shellStyle = shell ? getComputedStyle(shell) : null;
    return {
      effectiveColorPattern: shell?.getAttribute("data-effective-color-pattern"),
      rootEffectiveColorPattern: document.documentElement.getAttribute("data-effective-color-pattern"),
      rootBackgroundToken: rootStyle.getPropertyValue("--background").trim(),
      bodyBackground: getComputedStyle(document.body).backgroundImage,
      shellColor: shellStyle?.color,
      shellTextToken: shellStyle?.getPropertyValue("--text-0").trim(),
      drawerBackground: drawer ? getComputedStyle(drawer).backgroundColor : "",
      drawerBackdropFilter: drawer ? getComputedStyle(drawer).backdropFilter : "",
      drawerBoxShadow: drawer ? getComputedStyle(drawer).boxShadow : "",
      outlineButtons: outlineButtons.map((button) => {
        const style = getComputedStyle(button);
        return {
          color: style.color,
          backgroundColor: style.backgroundColor,
          borderColor: style.borderColor,
        };
      }),
      navButtons: navButtons.map((button) => {
        const style = getComputedStyle(button);
        return {
          text: button.textContent?.trim(),
          pressed: button.getAttribute("aria-pressed"),
          color: style.color,
          backgroundColor: style.backgroundColor,
        };
      }),
    };
  });
  if (lightPreferencesState.effectiveColorPattern !== "light") {
    throw new Error(`Preferences render did not enter light mode: ${lightPreferencesState.effectiveColorPattern}`);
  }
  if (lightPreferencesState.rootEffectiveColorPattern !== "light") {
    throw new Error(`document root did not receive light mode: ${lightPreferencesState.rootEffectiveColorPattern}`);
  }
  if (lightPreferencesState.rootBackgroundToken !== "#f4f4f5") {
    throw new Error(`document root did not receive light variables: ${lightPreferencesState.rootBackgroundToken}`);
  }
  if (lightPreferencesState.bodyBackground.includes("#10131a")) {
    throw new Error(`body background is still dark-themed: ${lightPreferencesState.bodyBackground}`);
  }
  if (lightPreferencesState.shellColor === "oklch(0.93 0.008 250)") {
    throw new Error("light app shell is still inheriting the dark foreground color");
  }
  if (colorAlpha(lightPreferencesState.drawerBackground) < 0.995) {
    throw new Error(`light Preferences drawer is translucent: ${lightPreferencesState.drawerBackground}`);
  }
  if (lightPreferencesState.drawerBackdropFilter !== "none") {
    throw new Error(`light Preferences drawer still blurs the workspace: ${lightPreferencesState.drawerBackdropFilter}`);
  }
  if (lightPreferencesState.drawerBoxShadow.includes("rgba(0, 0, 0")) {
    throw new Error(`light Preferences drawer still uses a dark-mode shadow: ${lightPreferencesState.drawerBoxShadow}`);
  }
  for (const [index, button] of lightPreferencesState.outlineButtons.entries()) {
    if (colorAlpha(button.backgroundColor) < 0.995) {
      throw new Error(`light Preferences outline button ${index} is translucent: ${button.backgroundColor}`);
    }
    if (button.color === button.backgroundColor || button.borderColor === button.backgroundColor) {
      throw new Error(`light Preferences outline button ${index} has collapsed color tokens: ${JSON.stringify(button)}`);
    }
  }
  for (const button of lightPreferencesState.navButtons) {
    if (button.pressed === "false" && button.color === "oklch(0.93 0.008 250)") {
      throw new Error(`light Preferences nav button still looks disabled: ${JSON.stringify(button)}`);
    }
  }
  await assertBoxInside(appearanceGroup, appearanceGroup.getByRole("button", { name: "Light", exact: true }), "Preferences Light button");
  await assertBoxInside(appearanceGroup, appearanceGroup.getByRole("button", { name: "System", exact: true }), "Preferences System button");
  await preferencesDrawer.getByRole("button", { name: "Editor" }).click();
  const editorGroup = preferencesDrawer.getByRole("region", { name: "Editor preferences" });
  await editorGroup.waitFor({ timeout: 5_000 });
  const fontSelect = editorGroup.getByRole("combobox", { name: "Editor font family" });
  await fontSelect.waitFor({ timeout: 5_000 });
  await assertBoxInside(editorGroup, fontSelect, "Preferences editor font select");
  await fontSelect.click();
  await page.getByRole("option", { name: /A Very Long Installed Developer Font Family Name That Should Truncate Safely/ }).click();
  await assertBoxInside(editorGroup, fontSelect, "Preferences editor font select with long font family");
  await editorGroup.getByText("Monaco minimap", { exact: true }).waitFor({ timeout: 5_000 });
  await preferencesDrawer.getByRole("button", { name: "Misc" }).click();
  const miscGroup = preferencesDrawer.getByRole("region", { name: "Misc preferences" });
  const miscSegments = preferencesDrawer.getByRole("group", { name: "Misc preference panels" });
  await miscGroup.waitFor({ timeout: 5_000 });
  await miscGroup.getByRole("button", { name: "Search" }).waitFor({ timeout: 5_000 });
  await miscGroup.getByRole("button", { name: "Decompiler" }).waitFor({ timeout: 5_000 });
  await miscGroup.getByRole("button", { name: "Save" }).waitFor({ timeout: 5_000 });
  await miscGroup.getByRole("button", { name: "Updates" }).waitFor({ timeout: 5_000 });
  await assertBoxInside(miscGroup, miscSegments, "Preferences Misc segmented control");
  await page.setViewportSize({ width: 560, height: 620 });
  await assertBoxInside(miscGroup, miscSegments, "Compact Preferences Misc segmented control");
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.keyboard.press(`${commandKey}+Comma`);
  await preferencesDrawer.waitFor({ state: "detached", timeout: 5_000 });
  await page.keyboard.down(commandKey);
  await page.keyboard.press("/");
  await page.keyboard.up(commandKey);
  const shortcutsDialog = page.getByRole("dialog", { name: "Keyboard Shortcuts" });
  await shortcutsDialog.waitFor({ timeout: 5_000 });
  await shortcutsDialog.getByRole("heading", { name: "Keyboard Shortcuts" }).waitFor({ timeout: 5_000 });
  await shortcutsDialog.getByText("Open Left Directory", { exact: true }).waitFor({ timeout: 5_000 });
  await shortcutsDialog.getByText("Open Right File", { exact: true }).waitFor({ timeout: 5_000 });
  const openRightFileRow = shortcutsDialog.locator("li", { hasText: "Open Right File" });
  await openRightFileRow.waitFor({ timeout: 5_000 });
  await openRightFileRow.getByText("Compare only", { exact: true }).waitFor({ timeout: 5_000 });
  await shortcutsDialog.getByText("Open Right Directory", { exact: true }).waitFor({ timeout: 5_000 });
  const openRightDirectoryRow = shortcutsDialog.locator("li", { hasText: "Open Right Directory" });
  await openRightDirectoryRow.waitFor({ timeout: 5_000 });
  await openRightDirectoryRow.getByText("Compare only", { exact: true }).waitFor({ timeout: 5_000 });
  await page.setViewportSize({ width: 720, height: 420 });
  const shortcutsDialogBox = await shortcutsDialog.boundingBox();
  if (!shortcutsDialogBox) {
    throw new Error("keyboard shortcuts dialog did not expose a bounding box at 720x420 viewport");
  }
  if (shortcutsDialogBox.y < 0 || shortcutsDialogBox.y + shortcutsDialogBox.height > 420) {
    throw new Error(
      `keyboard shortcuts dialog overflowed 420px viewport height: y=${shortcutsDialogBox.y}, height=${shortcutsDialogBox.height}, bottom=${shortcutsDialogBox.y + shortcutsDialogBox.height}`,
    );
  }
  await page.keyboard.press("Escape");
  await shortcutsDialog.waitFor({ state: "detached", timeout: 5_000 });
  for (const viewport of [
    { width: 1280, height: 800, label: "desktop" },
    { width: 1024, height: 640, label: "compact desktop" },
    { width: 720, height: 520, label: "narrow compact" },
  ]) {
    await assertViewportFits(page, viewport.width, viewport.height, viewport.label);
  }
  const buttonCount = await page.locator("button").count();
  const bodyText = await page.locator("body").innerText();

  if (messages.length > 0) {
    throw new Error(`browser console/page errors:\n${messages.join("\n")}`);
  }
  if (!bodyText.includes("Choose a JAR, ZIP, folder, or text file above on each side")) {
    throw new Error("frontend shell did not render compare empty-state message");
  }
  if (buttonCount < 10) {
    throw new Error(`frontend shell rendered too few buttons: ${buttonCount}`);
  }

  const viewPage = await browser.newPage({ viewport: { width: 1024, height: 640 } });
  await viewPage.goto(url, { waitUntil: "domcontentloaded" });
  await disableAnimations(viewPage);
  await viewPage.getByRole("button", { name: "Open View mode" }).click();
  await viewPage.getByRole("region", { name: "Workspace canvas" }).waitFor({ timeout: 5_000 });
  if (
    await viewPage.getByRole("group", { name: "Actions into left pane" }).count() !== 0 ||
    await viewPage.getByRole("group", { name: "Actions into right pane" }).count() !== 0
  ) {
    throw new Error("View mode exposes compare-only actions");
  }
  await viewPage.close();

  const textPage = await browser.newPage({ viewport: { width: 1024, height: 640 } });
  await textPage.goto(url, { waitUntil: "domcontentloaded" });
  await disableAnimations(textPage);
  await textPage.getByRole("button", { name: "Open Text mode" }).click();
  await textPage.getByRole("main", { name: "Free text workspace" }).waitFor({ timeout: 5_000 });
  await textPage.getByText("Confirm a comparison to create a temporary diff result.", { exact: true }).waitFor({ timeout: 5_000 });
  if (await textPage.locator(".free-text-result-panel .monaco-diff-editor").count()) {
    throw new Error("Free text rendered a diff result before the user confirmed comparison");
  }
  if (await textPage.getByRole("group", { name: "Filter by status" }).count()) {
    throw new Error("Free text rendered the compare-only tree filter");
  }
  await textPage.getByRole("button", { name: "Clear drafts", exact: true }).waitFor({ timeout: 5_000 });
  await textPage.close();

  var mockedPage = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const mockMessages = [];
  mockedPage.on("console", (message) => {
    if (!["debug", "info"].includes(message.type())) {
      mockMessages.push(`${message.type()}: ${message.text()}`);
    }
  });
  mockedPage.on("pageerror", (error) => {
    // Monaco's WordHighlighter rejects its pending Delayer with a documented
    // cancellation while an editor is disposed. Its gutter can likewise race
    // a disposed diff model and report an invalid line number. The
    // model/widget ownership errors that this verifier guards remain unsuppressed.
    const message = `${error.name}: ${error.message}`.toLowerCase();
    if (message.includes("canceled") || message.includes("illegal value for linenumber")) return;
    mockMessages.push(`pageerror: ${error.stack || error.message}`);
  });
  await mockedPage.addInitScript(() => {
    const opened = {};
    const searchCalls = [];
    window.__LCDIFF_RENDER_SEARCH_CALLS__ = searchCalls;
    const archives = {
      "/fixtures/left.jar": {
        path: "/fixtures/left.jar",
        metadata: { sourceKind: "archive", signed: false, multiRelease: false, zip64: false },
        entries: [
          { path: "com/example/App.class", kind: "class", uncompressedSize: 64 },
          { path: "com/example/Meta.class", kind: "class", uncompressedSize: 66 },
          { path: "assets/blob.bin", kind: "binary", uncompressedSize: 4 },
          { path: "config.txt", kind: "text", uncompressedSize: 8 },
          { path: "left-only-folder/nested.txt", kind: "text", uncompressedSize: 6 },
          { path: "left-only.txt", kind: "text", uncompressedSize: 4 },
        ],
      },
      "/fixtures/right.jar": {
        path: "/fixtures/right.jar",
        metadata: { sourceKind: "archive", signed: true, multiRelease: false, zip64: false },
        entries: [
          { path: "com/example/App.class", kind: "class", uncompressedSize: 65 },
          { path: "com/example/Meta.class", kind: "class", uncompressedSize: 67 },
          { path: "assets/blob.bin", kind: "binary", uncompressedSize: 4 },
          { path: "config.txt", kind: "text", uncompressedSize: 9 },
          { path: "right-only.txt", kind: "text", uncompressedSize: 5 },
        ],
      },
    };
    const viewSources = {
      "/fixtures/view.jar": {
        id: "view:/fixtures/view.jar",
        path: "/fixtures/view.jar",
        name: "view.jar",
        kind: "archive",
        entryCount: 2,
      },
    };
    const viewPairs = {
      "view:/fixtures/view.jar": [
        {
          path: "ViewOnly.class",
          status: "onlyLeft",
          left: { path: "ViewOnly.class", kind: "class" },
        },
        {
          path: "readme.txt",
          status: "onlyLeft",
          left: { path: "readme.txt", kind: "text" },
        },
      ],
    };
    const pairs = [
      {
        path: "com/example/App.class",
        status: "different",
        left: { path: "com/example/App.class", kind: "class" },
        right: { path: "com/example/App.class", kind: "class" },
      },
      {
        path: "com/example/Meta.class",
        status: "different",
        left: { path: "com/example/Meta.class", kind: "class" },
        right: { path: "com/example/Meta.class", kind: "class" },
      },
      {
        path: "assets/blob.bin",
        status: "different",
        left: { path: "assets/blob.bin", kind: "binary" },
        right: { path: "assets/blob.bin", kind: "binary" },
      },
      {
        path: "config.txt",
        status: "different",
        left: { path: "config.txt", kind: "text" },
        right: { path: "config.txt", kind: "text" },
      },
      {
        path: "left-only-folder/nested.txt",
        status: "onlyLeft",
        left: { path: "left-only-folder/nested.txt", kind: "text" },
      },
      {
        path: "left-only.txt",
        status: "onlyLeft",
        left: { path: "left-only.txt", kind: "text" },
      },
      {
        // An expandable archive is a folder row, and it has to carry the same
        // status colour as the loose files beside it.
        path: "ttl.jar",
        status: "onlyLeft",
        left: { path: "ttl.jar", kind: "archive" },
      },
      {
        path: "right-only.txt",
        status: "onlyRight",
        right: { path: "right-only.txt", kind: "text" },
      },
    ];
    let nextCallback = 1;
    let commitCount = 0;
    const tempSession = {
      id: "render-temp-merge",
      targetSide: "right",
      workingName: "working.jar",
      entryCount: 3,
      appliedSourceCount: 1,
      exportedPath: null,
    };
    const tempCreations = [];
    const tempTargetInstallations = [];
    window.__LCDIFF_RENDER_TEMP_CREATIONS__ = tempCreations;
    window.__LCDIFF_RENDER_TEMP_TARGET_INSTALLATIONS__ = tempTargetInstallations;
    const callbacks = new Map();
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener: (_event, id) => callbacks.delete(id),
    };
    window.__TAURI_INTERNALS__ = {
      metadata: {
        currentWindow: { label: "main" },
        currentWebview: { label: "main" },
      },
      callbacks,
      transformCallback(callback) {
        const id = nextCallback++;
        callbacks.set(id, callback);
        return id;
      },
      unregisterCallback(id) {
        callbacks.delete(id);
      },
      runCallback(id, payload) {
        callbacks.get(id)?.(payload);
      },
      async invoke(cmd, args) {
        if (cmd === "plugin:event|listen") return nextCallback++;
        if (cmd === "plugin:event|unlisten") return undefined;
        if (cmd === "plugin:updater|check") {
          if (!window.__LCDIFF_RENDER_UPDATE_AVAILABLE__) return null;
          return {
            rid: 1001,
            currentVersion: "0.3.4",
            version: "0.3.5",
            date: "2026-07-10T00:00:00Z",
            body: "Render verifier update",
            rawJson: {},
          };
        }
        if (cmd === "plugin:app|bundle_type") return "app";
        if (cmd === "plugin:updater|download") return 2;
        if (cmd === "plugin:updater|install") return undefined;
        if (cmd === "plugin:opener|open_url") {
          window.__LCDIFF_RENDER_OPENED_UPDATE_URL__ = args.url;
          return undefined;
        }
        if (cmd === "plugin:process|restart") {
          window.__LCDIFF_RENDER_RESTARTED__ = true;
          return undefined;
        }
        if (cmd === "platform_hints") return {};
        if (cmd === "pending_open_paths") return [];
        if (cmd === "list_system_fonts") {
          return new Promise((resolve) => {
            setTimeout(() => resolve([
              { family: "Monaco", monospaceLikely: true },
            ]), 1_500);
          });
        }
        if (cmd === "validate_path") {
          if (args.raw === "/fixtures/not-a-zip.jar") {
            throw new Error("not a valid zip/jar");
          }
          return args.raw;
        }
        if (cmd === "open_archive") {
          opened[args.side] = archives[args.path];
          return archives[args.path];
        }
        if (cmd === "create_temp_target") {
          tempCreations.push(args.creation);
          const targetSide = args.sourceSide === "left" ? "right" : "left";
          const source = opened[args.sourceSide];
          if (!source) throw new Error(`temporary target source is not open: ${args.sourceSide}`);
          const workingName = args.creation.kind === "empty"
            ? `temporary-target.${args.creation.extension}`
            : source.path.split("/").at(-1);
          const target = args.creation.kind === "empty"
            ? {
              path: workingName,
              metadata: { sourceKind: "archive", signed: false, multiRelease: false, zip64: false },
              entries: [],
            }
            : {
              ...source,
              path: workingName,
              metadata: { ...source.metadata },
              entries: source.entries.map((entry) => ({ ...entry })),
            };
          opened[targetSide] = target;
          const session = {
            ...tempSession,
            targetSide,
            workingName,
            entryCount: target.entries.length,
            appliedSourceCount: 0,
          };
          tempTargetInstallations.push({
            targetSide: session.targetSide,
            workingName: session.workingName,
            entryCount: session.entryCount,
          });
          return session;
        }
        if (cmd === "preview_merge_all_conflicts") {
          return { newEntries: ["selected.txt"], conflicts: ["conflict.txt", "skipped.txt"] };
        }
        if (cmd === "stage_temp_merge_all") return undefined;
        if (cmd === "apply_temp_merge") return { ...tempSession, appliedSourceCount: 2 };
        if (cmd === "save_temp_target_as") return { ...tempSession, exportedPath: args.path };
        if (cmd === "discard_temp_target") return { kind: "discarded" };
        if (cmd === "open_view_source") {
          const summary = viewSources[args.path];
          if (!summary) throw new Error(`unexpected open_view_source fixture: ${JSON.stringify(args)}`);
          return summary;
        }
        if (cmd === "list_view_sources") return [];
        if (cmd === "close_view_source") return undefined;
        if (cmd === "stage_view_write") return undefined;
        if (cmd === "unstage_view_write") return undefined;
        if (cmd === "compute_view_nested_entries") {
          return { pairs: viewPairs[args.sourceId] ?? [] };
        }
        if (cmd === "read_view_entry") {
          if (args.entryPath === "ViewOnly.class") {
            return {
              path: args.entryPath,
              kind: "class",
              language: "java",
              content: "class ViewOnly {}",
            };
          }
          return {
            path: args.entryPath,
            kind: "text",
            language: "plaintext",
            content: `view content for ${args.entryPath}`,
          };
        }
        if (cmd === "disassemble_view_entry") {
          return `VIEW ASM BYTECODE for ${args.entryPath}`;
        }
        if (cmd === "search_view_source") return [{ entryPath: "readme.txt", kind: "path" }];
        if (cmd === "compute_diff") {
          return opened.left && opened.right ? { pairs } : { pairs: [] };
        }
        if (cmd === "find_rebuilt_entries") {
          return opened.left && opened.right ? ["com/example/Meta.class"] : [];
        }
        if (cmd === "read_entry") {
          if (args.entryPath === "assets/blob.bin") {
            return {
              path: args.entryPath,
              kind: "binary",
              language: "plaintext",
              details:
                args.side === "left"
                  ? "Binary · 4 bytes · SHA-256 left-sha · CRC32 11111111"
                  : "Binary · 4 bytes · SHA-256 right-sha · CRC32 22222222",
              content:
                args.side === "left"
                  ? "00000000  de ad be ef\n"
                  : "00000000  fe ed fa ce\n",
            };
          }
          if (args.entryPath.endsWith(".class")) {
            const source =
              args.entryPath === "com/example/Meta.class"
                ? "class MetaSameSource {}"
                : `class ${args.side === "left" ? "Left" : "Right"}App {}`;
            return {
              path: args.entryPath,
              kind: "class",
              language: "java",
              content: source,
            };
          }
          if (args.entryPath.endsWith(".txt")) {
            return {
              path: args.entryPath,
              kind: "text",
              language: "plaintext",
              content: `${args.side} text content for ${args.entryPath}\nneedle line`,
            };
          }
          throw new Error(`unexpected read_entry fixture: ${JSON.stringify(args)}`);
        }
        if (cmd === "disassemble") {
          return `${args.side.toUpperCase()} ASM BYTECODE for ${args.entryPath}`;
        }
        if (cmd === "search") {
          searchCalls.push({
            side: args.side,
            query: args.query,
            options: args.options,
          });
          return args.side === "right" ? [{ entryPath: "right-only.txt", kind: "path" }] : [];
        }
        if (cmd === "stage_copy") return undefined;
        if (cmd === "stage_write") return undefined;
        if (cmd === "unstage") return undefined;
        if (cmd === "clear_staged") return undefined;
        if (cmd === "commit_merge") {
          if (args.targetSide !== "right" || args.confirmSigned !== true) {
            throw new Error(`signed save was not confirmed: ${JSON.stringify(args)}`);
          }
          commitCount += 1;
          if (commitCount === 1 && args.backup !== false) {
            throw new Error(`first save should keep backup disabled by default: ${JSON.stringify(args)}`);
          }
          if (commitCount === 2 && args.backup !== true) {
            throw new Error(`second save should pass backup=true after checkbox toggle: ${JSON.stringify(args)}`);
          }
          return {
            rewrittenPath: "/fixtures/right.jar",
            signatureInvalidated: true,
            copiedEntries: commitCount,
          };
        }
        if (cmd === "prefetch_siblings") return undefined;
        throw new Error(`unexpected mock command: ${cmd}`);
      },
    };
  });
  await mockedPage.goto(url, { waitUntil: "domcontentloaded" });
  await disableAnimations(mockedPage);
  await mockedPage.evaluate(() => {
    localStorage.setItem("lcdiff.uiPreferences.v1", JSON.stringify({
      appearance: { colorPattern: "light" },
      editor: { fontFamily: "Monaco" },
      misc: { updates: { autoCheck: true } },
    }));
  });
  await mockedPage.reload({ waitUntil: "domcontentloaded" });
  await disableAnimations(mockedPage);
  await mockedPage.getByRole("main", { name: "Start LCDiff" }).waitFor({ timeout: 5_000 });
  await mockedPage.getByRole("button", { name: "Open Compare mode" }).click();
  await mockedPage.getByRole("button", { name: "Preferences", exact: true }).click();
  await mockedPage.getByRole("button", { name: "Editor", exact: true }).click();
  await mockedPage.getByLabel("Editor font family").getByText("Monaco").waitFor({ timeout: 500 });
  await mockedPage.getByRole("button", { name: "Misc", exact: true }).click();
  await mockedPage.getByRole("button", { name: "Updates", exact: true }).click();
  await mockedPage.evaluate(() => {
    window.__LCDIFF_RENDER_UPDATE_AVAILABLE__ = true;
  });
  await mockedPage.getByRole("button", { name: "Check for updates", exact: true }).click();
  await mockedPage.locator("text=LCDiff v0.3.5 is available.").first().waitFor({ timeout: 5_000 });
  await mockedPage
    .getByRole("dialog", { name: "Preferences" })
    .getByRole("button", { name: "Download and install", exact: true })
    .click();
  await mockedPage.locator("text=Update downloaded. Restart to finish.").first().waitFor({ timeout: 5_000 });
  await mockedPage.getByRole("button", { name: "Restart", exact: true }).waitFor({ timeout: 5_000 });
  await mockedPage.getByRole("button", { name: "Close preferences", exact: true }).click();
  await mockedPage.getByRole("dialog", { name: "Preferences" }).waitFor({ state: "detached", timeout: 5_000 });

  // Helpers for the new chip-based source UI. The path Input only renders while
  // the chip's Popover is open, so open the chip, act, then close (Escape).
  const archiveInput = () => mockedPage.getByPlaceholder("~/path/to/archive.jar or folder");
  const leftSourceTrigger = mockedPage.getByRole("button", { name: "Change left source", exact: true });
  const rightSourceTrigger = mockedPage.getByRole("button", { name: "Change right source", exact: true });
  async function openLeftPopover() {
    await leftSourceTrigger.click();
    await archiveInput().waitFor({ timeout: 5_000 });
  }
  async function openRightPopover() {
    await rightSourceTrigger.click();
    await archiveInput().waitFor({ timeout: 5_000 });
  }
  async function closePopover(trigger) {
    await mockedPage.keyboard.press("Escape");
    await mockedPage.waitForFunction(
      (element) => element.getAttribute("aria-expanded") === "false",
      await trigger.elementHandle(),
      { timeout: 5_000 },
    );
    await archiveInput().waitFor({ state: "detached", timeout: 5_000 });
  }

  // Tree and diff now live on separate workspace tabs; opening an entry switches
  // to the Diff tab and hides the tree, so return to the Files tab before any
  // tree-row interaction.
  async function showFilesTab() {
    await mockedPage.getByRole("tab", { name: /Files/ }).click();
    if (await mockedPage.getByRole("group", { name: "Diff view mode" }).count()) {
      throw new Error("Files tab still rendered the Source/Bytecode switch");
    }
  }
  async function closeSearchIfOpen() {
    const closeSearch = mockedPage.getByRole("button", { name: "Close search" });
    if (await closeSearch.count()) {
      await closeSearch.click();
      await mockedPage.locator(".search-surface").waitFor({ state: "detached", timeout: 5_000 });
    }
  }
  async function expandVisibleTree() {
    await closeSearchIfOpen();
    await mockedPage.getByRole("button", { name: "Expand all folders" }).click();
  }

  // Bad-path error shows inside the open left Popover as <small class="path-error">.
  await openLeftPopover();
  await archiveInput().fill("/fixtures/not-a-zip.jar");
  await archiveInput().press("Enter");
  await mockedPage.locator("small.path-error", { hasText: "not a valid zip/jar" }).waitFor({ timeout: 5_000 });
  // Recover: fixing the path detaches the error.
  await archiveInput().fill("/fixtures/left.jar");
  await archiveInput().press("Enter");
  await mockedPage.locator("small.path-error", { hasText: "not a valid zip/jar" }).waitFor({ state: "detached", timeout: 5_000 });
  await closePopover(leftSourceTrigger);

  // Open the right side.
  await openRightPopover();
  await archiveInput().fill("/fixtures/right.jar");
  await archiveInput().press("Enter");
  await closePopover(rightSourceTrigger);

  // Alt-click solos a status: Identical hides non-identical rows.
  const statusFilter = mockedPage.getByRole("group", { name: "Filter by status" });
  await statusFilter.getByRole("button", { name: /Show identical files/ }).click({ modifiers: ["Alt"] });
  await mockedPage.locator(".tree-file", { hasText: "right-only.txt" }).waitFor({ state: "detached", timeout: 5_000 });
  if (await mockedPage.locator(".tree-file", { hasText: "left-only.txt" }).count()) {
    throw new Error("Identical filter still showed left-only row");
  }
  // Restore the differences view for the subsequent search assertions.
  for (const name of ["identical", "modified", "meta only", "left only", "right only"]) {
    await statusFilter.getByRole("button", { name: new RegExp(`Show ${name} files`) }).click();
  }
  await mockedPage.locator(".tree-folder", { hasText: "com" }).waitFor({ timeout: 5_000 });
  if (await mockedPage.locator(".tree-file", { hasText: "App.class" }).count()) {
    throw new Error("Populated Files tree showed nested files before Expand all");
  }
  await mockedPage.getByRole("button", { name: "Expand all folders" }).click();
  await mockedPage.locator(".tree-file", { hasText: "App.class" }).waitFor({ timeout: 5_000 });
  const oneSidedFolder = mockedPage.locator(".tree-folder", { hasText: "left-only-folder" });
  await oneSidedFolder.waitFor({ timeout: 5_000 });
  if (await oneSidedFolder.locator(".tree-gap").count() !== 1) {
    throw new Error("One-sided folder did not render exactly one tree gap");
  }
  await mockedPage.getByRole("button", { name: "Collapse all folders" }).click();
  await mockedPage.locator(".tree-file", { hasText: "App.class" }).waitFor({ state: "detached", timeout: 5_000 });
  await mockedPage.getByRole("button", { name: "Expand all folders" }).click();
  await mockedPage.locator(".tree-file", { hasText: "App.class" }).waitFor({ timeout: 5_000 });
  const densityGeometry = await mockedPage.evaluate(() => {
    const height = (selector) => document.querySelector(selector)?.getBoundingClientRect().height ?? 0;
    return {
      command: height(".command-bar"),
      source: height(".source-rail"),
      tabs: height(".workspace-tabs"),
      treeHeader: height(".tree-header"),
      treeRow: height(".tree-row"),
      status: height(".status-bar"),
    };
  });
  const densityLimits = { command: 44, source: 50, tabs: 34, treeHeader: 26, treeRow: 26, status: 26 };
  for (const [surface, limit] of Object.entries(densityLimits)) {
    const actual = densityGeometry[surface];
    if (!actual || actual > limit) {
      throw new Error(`Dense ${surface} height is ${actual}px; expected at most ${limit}px`);
    }
  }
  const populatedLightState = await mockedPage.evaluate(() => {
    const shell = document.querySelector(".app-shell");
    const different = document.querySelector(".tree-file.different .status-chip");
    const leftOnly = document.querySelector(".tree-file.onlyLeft .status-chip");
    const rightOnly = document.querySelector(".tree-file.onlyRight .status-chip");
    const differentStyle = different ? getComputedStyle(different) : null;
    const leftStyle = leftOnly ? getComputedStyle(leftOnly) : null;
    const rightStyle = rightOnly ? getComputedStyle(rightOnly) : null;
    const patternButton = document.querySelector(".appearance-pattern-grid__button");
    const patternStyle = patternButton ? getComputedStyle(patternButton) : null;
    return {
      effectiveColorPattern: shell?.getAttribute("data-effective-color-pattern"),
      rootEffectiveColorPattern: document.documentElement.getAttribute("data-effective-color-pattern"),
      differentChip: differentStyle ? { color: differentStyle.color, background: differentStyle.backgroundColor } : null,
      leftChip: leftStyle ? { color: leftStyle.color, background: leftStyle.backgroundColor } : null,
      rightChip: rightStyle ? { color: rightStyle.color, background: rightStyle.backgroundColor } : null,
      patternJustify: patternStyle?.justifyContent,
    };
  });
  if (
    populatedLightState.effectiveColorPattern !== "light" ||
    populatedLightState.rootEffectiveColorPattern !== "light"
  ) {
    throw new Error(`populated compare did not stay in light mode: ${JSON.stringify(populatedLightState)}`);
  }
  for (const [label, chip] of Object.entries({
    different: populatedLightState.differentChip,
    left: populatedLightState.leftChip,
    right: populatedLightState.rightChip,
  })) {
    if (!chip) {
      throw new Error(`missing populated light ${label} status chip`);
    }
    if (chip.background === "rgb(58, 47, 26)" || chip.background === "rgb(31, 51, 32)" || chip.background === "rgb(51, 35, 31)") {
      throw new Error(`populated light ${label} chip still uses dark status background: ${JSON.stringify(chip)}`);
    }
  }

  // Compare carries its status colour on the chip; names stay neutral.
  const compareStatusColour = await mockedPage.evaluate(() => {
    const rgb = (hex) => {
      const [r, g, b] = hex.replace("#", "").match(/.{2}/g).map((pair) => parseInt(pair, 16));
      return `rgb(${r}, ${g}, ${b})`;
    };
    const token = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const chipColour = (selector) => {
      const row = document.querySelector(selector);
      const chip = row?.querySelector(".status-chip");
      return chip ? getComputedStyle(chip).color : null;
    };
    return {
      different: [chipColour(".tree-file.different"), rgb(token("--status-diff-text"))],
      onlyLeft: [chipColour(".tree-file.onlyLeft"), rgb(token("--status-left-text"))],
      onlyRight: [chipColour(".tree-file.onlyRight"), rgb(token("--status-right-text"))],
      archiveOnlyLeft: [chipColour(".tree-folder.onlyLeft"), rgb(token("--status-left-text"))],
    };
  });
  for (const [status, [actual, expected]] of Object.entries(compareStatusColour)) {
    if (!actual) {
      throw new Error(`compare tree has no ${status} row to colour-check`);
    }
    if (actual !== expected) {
      throw new Error(
        `compare mode lost the ${status} tree colour: got ${actual}, expected ${expected}`,
      );
    }
  }

  // Submit via the SearchBar Search button (MenuBar toggle is now "Toggle search").
  await mockedPage.getByRole("button", { name: "Toggle search" }).click();
  await mockedPage.getByPlaceholder("Search paths, text, constants").fill("right-only");
  await mockedPage.getByRole("button", { name: "Search files" }).waitFor({ timeout: 5_000 });
  await mockedPage.getByRole("button", { name: "Search files", exact: true }).click();
  await mockedPage.locator("text=Search matched 1 entries.").waitFor({ timeout: 5_000 });
  const searchCalls = await mockedPage.evaluate(() => window.__LCDIFF_RENDER_SEARCH_CALLS__);
  const expectedSearchOptions = { includePath: true, includeText: true, includeConstants: true };
  for (const side of ["left", "right"]) {
    const call = searchCalls.find((candidate) => candidate.side === side);
    if (!call) {
      throw new Error(`Search files did not search ${side}: ${JSON.stringify(searchCalls)}`);
    }
    if (call.query !== "right-only" || JSON.stringify(call.options) !== JSON.stringify(expectedSearchOptions)) {
      throw new Error(`Unexpected ${side} search call: ${JSON.stringify(call)}`);
    }
  }
  await mockedPage.locator(".search-result-row", { hasText: "right-only.txt" }).click();
  await mockedPage.locator("text=right text content for right-only.txt").waitFor({ timeout: 5_000 });

  await showFilesTab();
  await mockedPage.getByRole("button", { name: "Toggle search" }).click();
  await mockedPage.getByText("Clear results", { exact: true }).waitFor({ timeout: 5_000 });
  await mockedPage.getByRole("button", { name: "Clear results" }).click();

  // Metadata-only detection: the backend verdict -> differentMetadataOnly badge.
  await showFilesTab();
  await expandVisibleTree();
  const metadataRow = mockedPage.locator(".tree-file", { hasText: "Meta.class" });
  await metadataRow.waitFor({ timeout: 5_000 });
  await metadataRow.click({ force: true });
  await mockedPage.locator("text=class MetaSameSource").first().waitFor({ timeout: 10_000 });
  await showFilesTab();
  await mockedPage.locator(".tree-file.differentMetadataOnly", { hasText: "Meta.class" }).waitFor({ timeout: 10_000 });

  await showFilesTab();
  const configRow = mockedPage.locator(".tree-file", { hasText: "config.txt" });
  await configRow.waitFor({ timeout: 5_000 });
  await configRow.click();
  const appRow = mockedPage.locator(".tree-file", { hasText: "App.class" });
  const leftPaneActions = mockedPage.getByRole("group", { name: "Actions into left pane" });
  const rightPaneActions = mockedPage.getByRole("group", { name: "Actions into right pane" });
  await leftPaneActions.waitFor({ timeout: 5_000 });
  await rightPaneActions.waitFor({ timeout: 5_000 });
  const leftActionLabels = await leftPaneActions.getByRole("button").allTextContents();
  const rightActionLabels = await rightPaneActions.getByRole("button").allTextContents();
  if (JSON.stringify(leftActionLabels) !== JSON.stringify(["Copy file ←", "Take all ←", "Move hunk ←"])) {
    throw new Error(`Unexpected left-pane action order: ${JSON.stringify(leftActionLabels)}`);
  }
  if (JSON.stringify(rightActionLabels) !== JSON.stringify(["Move hunk →", "Take all →", "Copy file →"])) {
    throw new Error(`Unexpected right-pane action order: ${JSON.stringify(rightActionLabels)}`);
  }
  await mockedPage.getByRole("group", { name: "Diff view mode" }).waitFor({ timeout: 5_000 });
  const populatedCompareText = await mockedPage.locator("body").innerText();
  if (populatedCompareText.includes("Left Target") || populatedCompareText.includes("Right Target")) {
    throw new Error("Diff toolbar rendered obsolete target labels");
  }

  const contentLineFilter = mockedPage.getByRole("group", { name: "Content line filter" });
  await contentLineFilter.waitFor({ timeout: 5_000 });
  const showAllLines = contentLineFilter.getByRole("button", { name: "Show all content lines" });
  const showDiffLines = contentLineFilter.getByRole("button", { name: "Show differences only" });
  if (await showAllLines.getAttribute("aria-pressed") !== "true") {
    throw new Error("Compare content filter did not default to All");
  }
  await showDiffLines.click();
  if (await showDiffLines.getAttribute("aria-pressed") !== "true") {
    throw new Error("Compare content filter did not select Differences");
  }

  const centerCluster = mockedPage.locator(".diff-toolbar-center");
  const centerOwnsFilter = await centerCluster
    .getByRole("group", { name: "Content line filter" })
    .count();
  const centerOwnsNavigator = await centerCluster
    .getByRole("group", { name: "Diff block navigation" })
    .count();
  if (centerOwnsFilter !== 1 || centerOwnsNavigator !== 1) {
    throw new Error("Compare toolbar center does not own the line filter and diff navigator");
  }
  const centerLayout = await centerCluster.evaluate((element) => {
    const style = getComputedStyle(element);
    return { display: style.display, overflowX: style.overflowX };
  });
  if (centerLayout.display !== "flex" || centerLayout.overflowX !== "auto") {
    throw new Error(`Compare toolbar center layout is not protected: ${JSON.stringify(centerLayout)}`);
  }

  // A Compare edit must stage immediately; switching tabs must not be required
  // to trigger Monaco's blur event and preserve the edit.
  const compareModifiedEditor = mockedPage.locator(".monaco-diff-editor .editor.modified");
  const compareModifiedTextarea = compareModifiedEditor.locator("textarea");
  if (!(await compareModifiedTextarea.isEditable())) {
    throw new Error("Compare modified editor is read-only");
  }
  await compareModifiedEditor.locator(".view-lines").click({ position: { x: 80, y: 20 } });
  await mockedPage.keyboard.type(" E2E_COMPARE_EDIT");
  await mockedPage.getByRole("button", { name: "Save to archive (1)" }).waitFor({ timeout: 5_000 });
  await mockedPage.getByRole("button", { name: "Clear staged", exact: true }).click();
  await mockedPage.getByRole("button", { name: "Save to archive (0)" }).waitFor({ timeout: 5_000 });

  // Compact-width regression: a populated Diff keeps a usable tab-scroll lane
  // beside the fixed Source/Bytecode switch instead of collapsing to zero.
  await assertViewportFits(mockedPage, 720, 520, "populated compact diff");
  const compactContentFilter = mockedPage.getByRole("group", { name: "Content line filter" });
  const [contentFilterBox, centerClusterBox] = await Promise.all([
    compactContentFilter.boundingBox(),
    mockedPage.locator(".diff-toolbar-center").boundingBox(),
  ]);
  if (!contentFilterBox || contentFilterBox.width <= 0) {
    throw new Error("Compact Compare content filter is not visible");
  }
  if (!centerClusterBox || centerClusterBox.width < contentFilterBox.width) {
    throw new Error(`Compact toolbar center clipped the content filter: ${JSON.stringify({
      contentFilterBox,
      centerClusterBox,
    })}`);
  }
  const compactTabScroll = mockedPage.locator(".workspace-tabs-scroll");
  const compactViewSwitch = mockedPage.getByRole("group", { name: "Diff view mode" });
  const [tabScrollBox, viewSwitchBox, tabScrollMinWidth] = await Promise.all([
    compactTabScroll.boundingBox(),
    compactViewSwitch.boundingBox(),
    compactTabScroll.evaluate((element) => getComputedStyle(element).minWidth),
  ]);
  if (tabScrollMinWidth !== "48px") {
    throw new Error(`Compact Diff tab scroll minimum is ${tabScrollMinWidth}; expected 48px`);
  }
  if (!tabScrollBox || tabScrollBox.width < 48) {
    throw new Error(`Compact Diff tab scroll collapsed: ${JSON.stringify(tabScrollBox)}`);
  }
  if (!viewSwitchBox || viewSwitchBox.width <= 0) {
    throw new Error("Compact Diff view switch is not visible");
  }
  const verticalOverlap = Math.min(
    tabScrollBox.y + tabScrollBox.height,
    viewSwitchBox.y + viewSwitchBox.height,
  ) - Math.max(tabScrollBox.y, viewSwitchBox.y);
  if (verticalOverlap <= 0) {
    throw new Error("Compact Diff tab scroll and view switch do not coexist in the same strip");
  }
  const geometryTolerance = 1;
  const tabScrollRight = tabScrollBox.x + tabScrollBox.width;
  if (tabScrollRight > viewSwitchBox.x + geometryTolerance) {
    throw new Error(
      `Compact Diff tab scroll overlays view switch: tabsRight=${tabScrollRight}, switchLeft=${viewSwitchBox.x}`,
    );
  }

  const mergeActions = mockedPage.locator(".merge-actions");
  const diffNavigator = mockedPage.getByRole("group", { name: "Diff block navigation" });
  await diffNavigator.waitFor({ timeout: 5_000 });
  const [mergeActionsBox, leftPaneActionsBox, rightPaneActionsBox, diffNavigatorBox] = await Promise.all([
    mergeActions.boundingBox(),
    leftPaneActions.boundingBox(),
    rightPaneActions.boundingBox(),
    diffNavigator.boundingBox(),
  ]);
  if (!mergeActionsBox || !leftPaneActionsBox || !rightPaneActionsBox || !diffNavigatorBox) {
    throw new Error("Compact Diff pane-action geometry is unavailable");
  }
  const mergeLeft = mergeActionsBox.x;
  const mergeRight = mergeActionsBox.x + mergeActionsBox.width;
  const mergeMidpoint = mergeActionsBox.x + mergeActionsBox.width / 2;
  const leftActionsRight = leftPaneActionsBox.x + leftPaneActionsBox.width;
  const rightActionsRight = rightPaneActionsBox.x + rightPaneActionsBox.width;
  if (
    leftPaneActionsBox.x < mergeLeft - geometryTolerance ||
    leftActionsRight > mergeMidpoint + geometryTolerance
  ) {
    throw new Error(
      `Compact left-pane actions crossed their half: group=${JSON.stringify(leftPaneActionsBox)}, midpoint=${mergeMidpoint}`,
    );
  }
  if (
    rightPaneActionsBox.x < mergeMidpoint - geometryTolerance ||
    rightActionsRight > mergeRight + geometryTolerance
  ) {
    throw new Error(
      `Compact right-pane actions crossed their half: group=${JSON.stringify(rightPaneActionsBox)}, midpoint=${mergeMidpoint}`,
    );
  }
  const navigatorRight = diffNavigatorBox.x + diffNavigatorBox.width;
  if (
    diffNavigatorBox.x < mergeLeft - geometryTolerance ||
    navigatorRight > mergeRight + geometryTolerance ||
    diffNavigatorBox.y < mergeActionsBox.y - geometryTolerance ||
    diffNavigatorBox.y + diffNavigatorBox.height > mergeActionsBox.y + mergeActionsBox.height + geometryTolerance
  ) {
    throw new Error(
      `Compact Diff navigator escaped merge actions: navigator=${formatBox(diffNavigatorBox)}, merge=${formatBox(mergeActionsBox)}`,
    );
  }
  if (boxesOverlap(diffNavigatorBox, leftPaneActionsBox) || boxesOverlap(diffNavigatorBox, rightPaneActionsBox)) {
    throw new Error(
      `Compact Diff navigator overlaps pane action groups: navigator=${formatBox(diffNavigatorBox)}, left=${formatBox(leftPaneActionsBox)}, right=${formatBox(rightPaneActionsBox)}`,
    );
  }
  await mockedPage.setViewportSize({ width: 1280, height: 720 });

  await showFilesTab();
  await appRow.waitFor({ timeout: 5_000 });
  await appRow.click();

  // Bytecode view (LEFT/RIGHT ASM) then source view (LeftApp/RightApp).
  await mockedPage.getByRole("button", { name: "Show bytecode", exact: true }).click();
  await mockedPage.locator("text=LEFT ASM BYTECODE for com/example/App.class").waitFor({ timeout: 5_000 });
  await mockedPage.locator("text=RIGHT ASM BYTECODE for com/example/App.class").waitFor({ timeout: 5_000 });
  await mockedPage.getByRole("button", { name: "Show source", exact: true }).click();
  await mockedPage.locator("text=class LeftApp").waitFor({ timeout: 5_000 });
  await mockedPage.locator("text=class RightApp").waitFor({ timeout: 5_000 });

  // Copy-to-right staging: MenuBar badge "1 → right" + row badge "pending → right".
  const copyRightButton = mockedPage.getByRole("button", { name: "Copy file to right", exact: true });
  await copyRightButton.waitFor({ timeout: 5_000 });
  await copyRightButton.click();
  await mockedPage.locator(".command-bar").locator("text=→ right").waitFor({ timeout: 10_000 });
  await showFilesTab();
  await mockedPage.locator("text=copy → right").waitFor({ timeout: 10_000 });

  // Unstage via context menu: badges disappear.
  await showFilesTab();
  await appRow.click({ button: "right" });
  const unstageMenuItem = mockedPage.getByRole("menuitem", { name: "Unstage" });
  await unstageMenuItem.waitFor({ timeout: 5_000 });
  await unstageMenuItem.evaluate((element) => element.click());
  await mockedPage.locator("text=Unstaged com/example/App.class.").waitFor({ timeout: 5_000 });
  if (await mockedPage.locator(".command-bar").locator("text=→ right").count()) {
    throw new Error("MenuBar staged badge still present after unstage");
  }
  await mockedPage.locator("text=copy → right").waitFor({ state: "detached", timeout: 5_000 });

  // Re-stage. The copy button is enabled only once the pair is selected, so a
  // plain (non-forced) click auto-waits for that precondition.
  await showFilesTab();
  await appRow.click();
  await copyRightButton.click();
  await mockedPage.locator(".command-bar").locator("text=→ right").waitFor({ timeout: 10_000 });
  await showFilesTab();
  await mockedPage.locator("text=copy → right").waitFor({ timeout: 10_000 });

  // Binary preview details + hex dump.
  await showFilesTab();
  const binaryRow = mockedPage.locator(".tree-file", { hasText: "blob.bin" });
  await binaryRow.click();
  await mockedPage.locator("text=LEFT: Binary · 4 bytes · SHA-256 left-sha · CRC32 11111111").waitFor({ timeout: 5_000 });
  await mockedPage.locator("text=RIGHT: Binary · 4 bytes · SHA-256 right-sha · CRC32 22222222").waitFor({ timeout: 5_000 });
  await mockedPage.locator("text=00000000  de ad be ef").waitFor({ timeout: 5_000 });
  await mockedPage.locator("text=00000000  fe ed fa ce").waitFor({ timeout: 5_000 });

  // Bulk copy: modifier-click two rows, then the context menu copies them at once.
  await showFilesTab();
  const clickModifier = process.platform === "darwin" ? "Meta" : "Control";
  const bulkConfigRow = mockedPage.locator("button.tree-file", { hasText: "config.txt" });
  await bulkConfigRow.click({ modifiers: [clickModifier] });
  await mockedPage.locator("button.tree-file", { hasText: "left-only.txt" })
    .click({ modifiers: [clickModifier] });
  await bulkConfigRow.click({ button: "right" });
  await mockedPage.getByRole("menuitem", { name: "Copy 2 files to right" }).click();
  await mockedPage.locator("text=Staged 2 files → right").waitFor({ timeout: 5_000 });

  // Single-mode switch guard: asked to save or discard while staged.
  await mockedPage.getByRole("button", { name: "View mode" }).click();
  const stagedNavDialog = mockedPage.getByRole("dialog", { name: "Unsaved changes" });
  await stagedNavDialog.locator("text=switching to View mode").waitFor({ timeout: 5_000 });
  // The panel must sit in the middle of the window, not drift to an edge.
  const navDialogBox = await stagedNavDialog.boundingBox();
  const navViewport = mockedPage.viewportSize();
  if (
    !navDialogBox ||
    Math.abs(navDialogBox.x + navDialogBox.width / 2 - navViewport.width / 2) > 4 ||
    Math.abs(navDialogBox.y + navDialogBox.height / 2 - navViewport.height / 2) > 4
  ) {
    throw new Error(`unsaved-changes dialog is not centred: ${JSON.stringify(navDialogBox)}`);
  }
  const navButtonLabels = ["Cancel", "Discard and continue", "Save and continue"];
  const navButtonBoxes = [];
  for (const label of navButtonLabels) {
    const box = await stagedNavDialog.getByRole("button", { name: label }).boundingBox();
    if (!box) throw new Error(`unsaved-changes dialog is missing the ${label} button`);
    navButtonBoxes.push(box);
    if (box.x < navDialogBox.x || box.x + box.width > navDialogBox.x + navDialogBox.width) {
      throw new Error(`unsaved-changes dialog action overflows the panel: ${label}`);
    }
  }
  if (navButtonBoxes.some((box) => Math.abs(box.y - navButtonBoxes[0].y) > 2)) {
    throw new Error("unsaved-changes dialog wraps its actions onto multiple rows");
  }
  await stagedNavDialog.getByRole("button", { name: "Cancel" }).click();
  await stagedNavDialog.waitFor({ state: "detached", timeout: 5_000 });

  // Clear staged (MenuBar icon button): badges gone.
  await mockedPage.getByRole("button", { name: "Clear staged", exact: true }).click();
  await mockedPage.locator("text=Cleared unsaved changes.").waitFor({ timeout: 5_000 });
  if (await mockedPage.locator(".command-bar").locator("text=→ right").count()) {
    throw new Error("MenuBar staged badge still present after clear staged");
  }
  await mockedPage.locator("text=copy → right").waitFor({ state: "detached", timeout: 5_000 });

  // Now the switch to View succeeds; SourceChips renders only the left chip.
  await mockedPage.getByRole("button", { name: "View mode" }).click();
  await mockedPage.getByRole("button", { name: "Change left source", exact: true }).waitFor({ timeout: 5_000 });
  if (
    await mockedPage.getByRole("group", { name: "Actions into left pane" }).count() ||
    await mockedPage.getByRole("group", { name: "Actions into right pane" }).count()
  ) {
    throw new Error("View mode still rendered compare-only actions");
  }
  if (await mockedPage.getByRole("button", { name: "Change right source", exact: true }).count()) {
    throw new Error("View mode still rendered the right source chip");
  }
  if (await mockedPage.getByRole("group", { name: "Filter by status" }).count()) {
    throw new Error("View mode still rendered the compare-only tree filter");
  }
  await openLeftPopover();
  await archiveInput().fill("/fixtures/view.jar");
  await archiveInput().press("Enter");
  await closePopover(leftSourceTrigger);
  await mockedPage.getByRole("navigation", { name: "View sources" }).waitFor({ timeout: 5_000 });
  await mockedPage.getByRole("tablist", { name: "Open View sources" }).waitFor({ timeout: 5_000 });
  await mockedPage.getByRole("tab", { name: /view\.jar/ }).waitFor({ timeout: 5_000 });
  await mockedPage.getByRole("button", { name: "Expand all folders", exact: true }).waitFor({ timeout: 5_000 });
  await mockedPage.getByRole("button", { name: "Collapse all folders", exact: true }).waitFor({ timeout: 5_000 });
  const viewEntryRow = mockedPage.locator(".tree-file", { hasText: "ViewOnly.class" });
  await viewEntryRow.waitFor({ timeout: 5_000 });
  // View has one source, so every entry is "onlyLeft": the diff status colour
  // must not leak in and paint the whole tree green.
  const viewRowColour = await viewEntryRow.evaluate((row) => ({
    name: getComputedStyle(row.querySelector(".tree-name")).color,
    status: getComputedStyle(row).getPropertyValue("--status-left-text").trim(),
  }));
  const statusRgb = (([r, g, b]) => `rgb(${r}, ${g}, ${b})`)(
    viewRowColour.status.replace("#", "").match(/.{2}/g).map((pair) => parseInt(pair, 16)),
  );
  if (viewRowColour.name === statusRgb) {
    throw new Error(`View mode paints tree entries with the diff status colour: ${statusRgb}`);
  }
  await viewEntryRow.click();
  await mockedPage.getByRole("tab", { name: /ViewOnly\.class/ }).waitFor({ timeout: 5_000 });
  await mockedPage.locator("text=class ViewOnly").waitFor({ timeout: 5_000 });
  await showFilesTab();
  const viewTextRow = mockedPage.locator(".tree-file", { hasText: "readme.txt" });
  await viewTextRow.click();
  await mockedPage.getByRole("tab", { name: /readme\.txt/ }).waitFor({ timeout: 5_000 });
  const viewTextEditor = mockedPage.locator(".monaco-editor textarea").last();
  await viewTextEditor.waitFor({ state: "visible", timeout: 5_000 });
  if (!(await viewTextEditor.isEditable())) {
    throw new Error("View text editor is read-only");
  }
  await mockedPage.locator(".monaco-editor .view-lines").last().click({ position: { x: 80, y: 20 } });
  await mockedPage.keyboard.type(" E2E_VIEW_EDIT");
  await showFilesTab();
  await mockedPage.getByRole("button", { name: "Save to archive (1)" }).waitFor({ timeout: 5_000 });
  await mockedPage.getByRole("button", { name: "Clear staged", exact: true }).click();
  await mockedPage.getByRole("button", { name: "Save to archive (0)" }).waitFor({ timeout: 5_000 });

  async function verifyTemporaryMergeFixture(pattern, creation, expectedWorkingName, expectedTargetEntryCount) {
    await mockedPage.evaluate((nextPattern) => {
      localStorage.setItem("lcdiff.uiPreferences.v1", JSON.stringify({
        appearance: { colorPattern: nextPattern },
        misc: { updates: { autoCheck: false } },
      }));
    }, pattern);
    await mockedPage.reload({ waitUntil: "domcontentloaded" });
    await disableAnimations(mockedPage);
    await mockedPage.getByRole("button", { name: "Open Compare mode" }).click();
    await openLeftPopover();
    await archiveInput().fill("/fixtures/left.jar");
    await archiveInput().press("Enter");
    await closePopover(leftSourceTrigger);
    await openRightPopover();
    await mockedPage.getByRole("button", { name: "Create temp target..." }).click();
    const createDialog = mockedPage.getByRole("dialog", { name: "Create temporary merge target" });
    await createDialog.getByLabel("Temporary target type").click();
    await mockedPage.getByRole("option", {
      name: creation.kind === "empty" ? "Empty archive" : "Copy current source",
    }).click();
    if (creation.kind === "empty") {
      await createDialog.getByLabel("Archive extension").click();
      await mockedPage.getByRole("option", { name: `.${creation.extension}` }).click();
    }
    await createDialog.getByRole("button", { name: "Create temp target" }).click();
    const creations = await mockedPage.evaluate(() => window.__LCDIFF_RENDER_TEMP_CREATIONS__ ?? []);
    const actualCreation = creations.at(-1);
    if (JSON.stringify(actualCreation) !== JSON.stringify(creation)) {
      throw new Error(`temporary merge creation did not reach the backend: ${JSON.stringify(actualCreation)}`);
    }
    const targetInstallations = await mockedPage.evaluate(
      () => window.__LCDIFF_RENDER_TEMP_TARGET_INSTALLATIONS__ ?? [],
    );
    const actualTargetInstallation = targetInstallations.at(-1);
    const expectedTargetInstallation = {
      targetSide: "right",
      workingName: expectedWorkingName,
      entryCount: expectedTargetEntryCount,
    };
    if (JSON.stringify(actualTargetInstallation) !== JSON.stringify(expectedTargetInstallation)) {
      throw new Error(`temporary target was not installed into the mock backend: ${JSON.stringify(actualTargetInstallation)}`);
    }
    await mockedPage.getByText("TEMP TARGET - SESSION ONLY").waitFor({ timeout: 5_000 });
    await mockedPage.getByText("SOURCE - REPLACEABLE").waitFor({ timeout: 5_000 });
    await mockedPage.getByRole("button", { name: "Save temp as" }).waitFor({ timeout: 5_000 });
    await mockedPage.getByRole("button", { name: "Discard temp" }).waitFor({ timeout: 5_000 });
    const status = mockedPage.getByLabel("Temporary merge status");
    await status.waitFor({ timeout: 5_000 });
    if (!(await status.textContent()).includes(expectedWorkingName)) {
      throw new Error(`temporary merge status did not show ${expectedWorkingName}`);
    }
    const targetText = await rightSourceTrigger.innerText();
    if (!targetText.includes("TEMP TARGET - SESSION ONLY") || !targetText.includes(expectedWorkingName)) {
      throw new Error(`temporary target did not render in the right source slot: ${JSON.stringify(targetText)}`);
    }
    const tempMergeSource = mockedPage.locator(".tree-file", { hasText: "config.txt" });
    await tempMergeSource.waitFor({ timeout: 5_000 });
    await tempMergeSource.click();
    const mergeAllButton = mockedPage.getByRole("button", { name: "Merge all -> temp" });
    try {
      await mergeAllButton.waitFor({ timeout: 5_000 });
    } catch {
      throw new Error(`temporary merge action did not render after target installation: ${JSON.stringify({
        body: (await mockedPage.locator("body").innerText()).slice(-3000),
      })}`);
    }
    if (!(await mergeAllButton.isEnabled())) {
      throw new Error("temporary merge action is disabled after the mock target was installed");
    }
    await assertViewportFits(mockedPage, 1024, 640, `temporary merge ${pattern}`);
    await mergeAllButton.click();
    const conflictDialog = mockedPage.getByRole("dialog", { name: "Resolve merge conflicts" });
    await conflictDialog.getByRole("button", { name: "Overwrite all" }).waitFor({ timeout: 5_000 });
    await conflictDialog.getByRole("button", { name: "Skip all" }).waitFor({ timeout: 5_000 });
    const actualPattern = await mockedPage.locator(".app-shell").getAttribute("data-effective-color-pattern");
    if (actualPattern !== pattern) {
      throw new Error(`temporary merge fixture did not render ${pattern}: ${actualPattern}`);
    }
  }

  await verifyTemporaryMergeFixture("light", { kind: "empty", extension: "jar" }, "temporary-target.jar", 0);
  await verifyTemporaryMergeFixture("dark", { kind: "copyCurrent" }, "left.jar", 6);
  await mockedPage.evaluate(() => {
    localStorage.setItem("lcdiff.uiPreferences.v1", JSON.stringify({
      appearance: { colorPattern: "light" },
      editor: { fontFamily: "Monaco" },
      misc: { updates: { autoCheck: false } },
    }));
  });
  await mockedPage.reload({ waitUntil: "domcontentloaded" });
  await disableAnimations(mockedPage);
  await mockedPage.getByRole("button", { name: "Open Compare mode" }).click();
  await openLeftPopover();
  await archiveInput().fill("/fixtures/left.jar");
  await archiveInput().press("Enter");
  await closePopover(leftSourceTrigger);
  await openRightPopover();
  await archiveInput().fill("/fixtures/right.jar");
  await archiveInput().press("Enter");
  await closePopover(rightSourceTrigger);

  // Complete the mode lifecycle through Free text before returning to Compare.
  await mockedPage.getByRole("button", { name: "Text mode" }).click();
  await mockedPage.getByRole("main", { name: "Free text workspace" }).waitFor({ timeout: 5_000 });
  await mockedPage.getByRole("button", { name: "Clear drafts", exact: true }).waitFor({ timeout: 5_000 });

  // Back to Compare: right chip returns and no disposed Monaco owner is touched.
  await mockedPage.getByRole("button", { name: "Compare mode" }).click();
  await mockedPage.getByRole("button", { name: "Change right source", exact: true }).waitFor({ timeout: 5_000 });
  await mockedPage.getByRole("group", { name: "Filter by status" }).waitFor({ timeout: 5_000 });
  await openLeftPopover();
  await archiveInput().fill("/fixtures/left.jar");
  await archiveInput().press("Enter");
  await closePopover(leftSourceTrigger);
  await openRightPopover();
  await archiveInput().fill("/fixtures/right.jar");
  await archiveInput().press("Enter");
  await closePopover(rightSourceTrigger);
  await mockedPage.locator(".tree-folder", { hasText: "com" }).waitFor({ state: "attached", timeout: 5_000 });

  // Stage + signed-save (backup=false by default).
  const menuBarSaveStaged = mockedPage.getByRole("button", { name: /^Save to archive/ });
  const compareAppRow = mockedPage.locator(".tree-file.different", { hasText: "App.class" });
  // Selecting an entry and waiting for the copy button to enable is the precondition
  // for staging; a save reloads the archive and resets the selection, so re-select
  // and confirm the copy button is enabled before each stage.
  async function selectAppAndStageRight() {
    await showFilesTab();
    await expandVisibleTree();
    await compareAppRow.waitFor({ state: "visible", timeout: 5_000 });
    await compareAppRow.click({ force: true });
    await copyRightButton.click(); // auto-waits for enabled (selection committed)
    await mockedPage.locator(".command-bar").locator("text=→ right").waitFor({ timeout: 10_000 });
  }
  await selectAppAndStageRight();
  // Save via the MenuBar Save staged button (Popovers closed -> single match).
  await menuBarSaveStaged.waitFor({ state: "visible", timeout: 5_000 });
  await menuBarSaveStaged.click();
  await mockedPage.getByRole("heading", { name: "Signed JAR warning" }).waitFor({ timeout: 5_000 });
  await mockedPage.locator("text=Modifying it will invalidate the signature").waitFor({ timeout: 5_000 });
  const suppressSignedWarningCheckbox = mockedPage.getByLabel("Do not ask again for this file this session");
  await suppressSignedWarningCheckbox.waitFor({ timeout: 5_000 });
  await suppressSignedWarningCheckbox.evaluate((element) => element.click());
  await mockedPage.getByRole("button", { name: "Save anyway" }).click();
  await mockedPage.locator("text=Saved 1 entries to /fixtures/right.jar (signed archive is now invalid)").waitFor({ timeout: 5_000 });
  // The signed-save Dialog leaves the page briefly inert while Radix tears it down;
  // wait for it to fully detach before interacting with the tree again.
  await mockedPage.getByRole("heading", { name: "Signed JAR warning" }).waitFor({ state: "detached", timeout: 5_000 });

  // Re-stage + toggle backup in Preferences > Save + save (backup=true,
  // no second signed prompt thanks to session suppression).
  await selectAppAndStageRight();
  await mockedPage.getByRole("button", { name: "Preferences", exact: true }).click();
  await mockedPage.getByRole("button", { name: "Misc", exact: true }).click();
  await mockedPage.getByRole("button", { name: "Save", exact: true }).click();
  const backupCheckbox = mockedPage.getByLabel("Keep one overwritten .bak on save");
  await backupCheckbox.waitFor({ timeout: 5_000 });
  await backupCheckbox.evaluate((element) => element.click());
  await menuBarSaveStaged.waitFor({ state: "visible", timeout: 5_000 });
  await menuBarSaveStaged.click();
  await mockedPage.locator("text=Saved 2 entries to /fixtures/right.jar (signed archive is now invalid)").waitFor({ timeout: 5_000 });
  if (await mockedPage.getByRole("heading", { name: "Signed JAR warning" }).count()) {
    throw new Error("signed warning Dialog reappeared after session suppression");
  }

  if (mockMessages.length > 0) {
    throw new Error(`mocked browser console/page errors:\n${mockMessages.join("\n")}`);
  }
  await browser.close();
  console.log("frontend render passed");
} catch (error) {
  console.error(String(error));
  console.error(serverOutput.join(""));
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => undefined);
  server.kill();
}
