import { convertFileSrc } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  confirm as confirmDialog,
  open,
  save,
  type OpenDialogOptions,
  type SaveDialogOptions,
} from "@tauri-apps/plugin-dialog";

export type Unlisten = () => void;
type ListenErrorHandler = (error: unknown) => void;

export type WindowDragDropEvent = {
  payload:
    | { type: "enter"; paths: string[]; position: { x: number; y: number } }
    | { type: "over"; position: { x: number; y: number } }
    | { type: "drop"; paths: string[]; position: { x: number; y: number } }
    | { type: "leave" };
};

export type WindowCloseRequestEvent = {
  preventDefault(): void;
};

// Best effort: the listener may already be gone when the webview is tearing
// down (e.g. window destroyed right after cleanup).
export function dropUnlisten(unlisten: Unlisten | undefined): void {
  void Promise.resolve(unlisten?.()).catch(() => undefined);
}

function ownRegistration(
  register: () => Promise<Unlisten>,
  onError?: ListenErrorHandler,
): Unlisten {
  let disposed = false;
  let stop: Unlisten | undefined;

  void register()
    .then((unlisten) => {
      if (disposed) {
        dropUnlisten(unlisten);
      } else {
        stop = unlisten;
      }
    })
    .catch((error: unknown) => {
      if (!disposed) onError?.(error);
    });

  return () => {
    if (disposed) return;
    disposed = true;
    dropUnlisten(stop);
    stop = undefined;
  };
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function assetUrl(path: string): string {
  return isTauriRuntime() ? convertFileSrc(path) : path;
}

export function openPathDialog(
  options?: OpenDialogOptions & { multiple?: false },
): Promise<string | null>;
export function openPathDialog(
  options: OpenDialogOptions & { multiple: true },
): Promise<string[] | null>;
export function openPathDialog(
  options?: OpenDialogOptions,
): Promise<string | string[] | null> {
  return open(options);
}

export function savePathDialog(options?: SaveDialogOptions): Promise<string | null> {
  return save(options);
}

// Native window.confirm is a silent no-op in the Tauri webview (macOS WKWebView
// returns false without ever showing a dialog), so route confirmations through
// the dialog plugin in the desktop app and keep the browser fallback for dev.
export function confirmPrompt(message: string): Promise<boolean> {
  return isTauriRuntime()
    ? confirmDialog(message, { title: "LCDiff", kind: "warning" })
    : Promise.resolve(globalThis.confirm(message));
}

// Only the Windows webview reports drops in physical pixels; the macOS and GTK ones
// already use the logical pixels that window.innerWidth is measured in.
function toLogicalPosition(event: WindowDragDropEvent): WindowDragDropEvent {
  const { payload } = event;
  if (payload.type === "leave" || !navigator.userAgent.includes("Windows")) return event;
  const position = {
    x: payload.position.x / window.devicePixelRatio,
    y: payload.position.y / window.devicePixelRatio,
  };
  return { ...event, payload: { ...payload, position } };
}

export function subscribeWindowDragDrop(
  handler: (event: WindowDragDropEvent) => void,
  onError?: ListenErrorHandler,
): Unlisten {
  return ownRegistration(
    () => getCurrentWindow().onDragDropEvent((event) => handler(toLogicalPosition(event as WindowDragDropEvent))),
    onError,
  );
}

export function subscribeWindowCloseRequested(
  // preventDefault() must run synchronously, so this handler is never async.
  handler: (event: WindowCloseRequestEvent) => void,
  onError?: ListenErrorHandler,
): Unlisten {
  return ownRegistration(
    () => getCurrentWindow().onCloseRequested(handler),
    onError,
  );
}

export function destroyCurrentWindow(): Promise<void> {
  return getCurrentWindow().destroy();
}
