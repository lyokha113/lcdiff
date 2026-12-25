import { beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => {
  const currentWindow = {
    onDragDropEvent: vi.fn(),
    onCloseRequested: vi.fn(),
    destroy: vi.fn(),
  };
  return {
    convertFileSrc: vi.fn(),
    currentWindow,
    getCurrentWindow: vi.fn(() => currentWindow),
    open: vi.fn(),
    save: vi.fn(),
    confirm: vi.fn(),
  };
});

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: tauri.convertFileSrc,
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: tauri.getCurrentWindow,
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: tauri.open,
  save: tauri.save,
  confirm: tauri.confirm,
}));

import {
  assetUrl,
  confirmPrompt,
  destroyCurrentWindow,
  isTauriRuntime,
  openPathDialog,
  savePathDialog,
  subscribeWindowCloseRequested,
  subscribeWindowDragDrop,
} from "@/ipc/platform";

describe("platform adapter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    tauri.convertFileSrc.mockReturnValue("asset://font.ttf");
    tauri.currentWindow.onDragDropEvent.mockResolvedValue(vi.fn());
    tauri.currentWindow.onCloseRequested.mockResolvedValue(vi.fn());
    tauri.currentWindow.destroy.mockResolvedValue(undefined);
    tauri.open.mockResolvedValue("/tmp/a.jar");
    tauri.save.mockResolvedValue("/tmp/merged.jar");
    tauri.confirm.mockResolvedValue(true);
  });

  it("forwards exact dialog options and returns the selected path", async () => {
    const options = {
      multiple: false as const,
      filters: [{ name: "Archives", extensions: ["jar", "zip"] }],
    };

    await expect(openPathDialog(options)).resolves.toBe("/tmp/a.jar");
    expect(tauri.open).toHaveBeenCalledWith(options);
  });

  it("forwards exact Save As options and returns the backend destination", async () => {
    const options = {
      defaultPath: "working.jar",
      filters: [{ name: "Archives", extensions: ["jar", "zip", "war", "ear"] }],
    };

    await expect(savePathDialog(options)).resolves.toBe("/tmp/merged.jar");
    expect(tauri.save).toHaveBeenCalledWith(options);
  });

  it("keeps asset paths unchanged in a browser and converts them in Tauri", () => {
    expect(isTauriRuntime()).toBe(false);
    expect(assetUrl("/tmp/font.ttf")).toBe("/tmp/font.ttf");
    expect(tauri.convertFileSrc).not.toHaveBeenCalled();

    (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    expect(isTauriRuntime()).toBe(true);
    expect(assetUrl("/tmp/font.ttf")).toBe("asset://font.ttf");
    expect(tauri.convertFileSrc).toHaveBeenCalledWith("/tmp/font.ttf");
  });

  it("forwards drag/drop and close-request events", () => {
    const onDrop = vi.fn();
    const onClose = vi.fn();
    subscribeWindowDragDrop(onDrop);
    subscribeWindowCloseRequested(onClose);

    const dropEvent = {
      payload: { type: "drop" as const, paths: ["/tmp/a.jar"], position: { x: 10, y: 20 } },
    };
    const closeEvent = { preventDefault: vi.fn() };
    tauri.currentWindow.onDragDropEvent.mock.calls[0][0](dropEvent);
    tauri.currentWindow.onCloseRequested.mock.calls[0][0](closeEvent);

    expect(onDrop).toHaveBeenCalledWith(dropEvent);
    expect(onClose).toHaveBeenCalledWith(closeEvent);
  });

  it("disposes a delayed platform listener registration after unmount", async () => {
    let resolveListen!: (unlisten: () => void) => void;
    tauri.currentWindow.onDragDropEvent.mockReturnValue(new Promise((resolve) => {
      resolveListen = resolve;
    }));
    const stop = vi.fn();

    const unlisten = subscribeWindowDragDrop(vi.fn());
    unlisten();
    resolveListen(stop);
    await Promise.resolve();
    await Promise.resolve();

    expect(stop).toHaveBeenCalledOnce();
  });

  it("swallows a rejected unlisten so teardown never rejects unhandled", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    tauri.currentWindow.onDragDropEvent.mockResolvedValue(() => Promise.reject(new Error("gone")));

    const disposeBeforeListen = subscribeWindowDragDrop(vi.fn());
    disposeBeforeListen();
    const disposeAfterListen = subscribeWindowDragDrop(vi.fn());
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    disposeAfterListen();
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    process.off("unhandledRejection", unhandled);

    expect(unhandled).not.toHaveBeenCalled();
  });

  it("uses the native dialog plugin for confirmations in Tauri", async () => {
    (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    tauri.confirm.mockResolvedValueOnce(false);

    await expect(confirmPrompt("Discard unsaved changes and close LCDiff?")).resolves.toBe(false);
    expect(tauri.confirm).toHaveBeenCalledWith("Discard unsaved changes and close LCDiff?", {
      title: "LCDiff",
      kind: "warning",
    });
  });

  it("falls back to window.confirm in a browser", async () => {
    const confirmSpy = vi.spyOn(globalThis, "confirm").mockReturnValue(true);

    await expect(confirmPrompt("Clear both free text drafts?")).resolves.toBe(true);
    expect(confirmSpy).toHaveBeenCalledWith("Clear both free text drafts?");
    confirmSpy.mockRestore();
  });

  it("destroys the current native window through the adapter", async () => {
    await destroyCurrentWindow();

    expect(tauri.currentWindow.destroy).toHaveBeenCalledOnce();
  });

  it("converts drop positions to logical pixels on Windows only", () => {
    const agent = vi.spyOn(navigator, "userAgent", "get");
    vi.stubGlobal("devicePixelRatio", 2);
    const onDrop = vi.fn();
    subscribeWindowDragDrop(onDrop);
    const drop = tauri.currentWindow.onDragDropEvent.mock.calls[0][0];
    const payload = { type: "drop" as const, paths: ["/tmp/a.jar"], position: { x: 1000, y: 40 } };

    agent.mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    drop({ payload });
    agent.mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
    drop({ payload });

    expect(onDrop.mock.calls.map(([event]) => event.payload.position)).toEqual([
      { x: 500, y: 20 },
      { x: 1000, y: 40 },
    ]);
    vi.unstubAllGlobals();
    agent.mockRestore();
  });
});
