// Self-host the workspace Monaco runtime from the bundled `monaco-editor` package instead of letting
// `@monaco-editor/react` fetch it from the jsDelivr CDN at runtime. The default
// CDN loader makes every source/diff viewer depend on network access, which
// breaks the packaged desktop app offline and makes headless render checks
// non-deterministic. Importing this module for its side effects wires the
// loader and the web-worker factory to local assets so no network call occurs.
import { loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import editorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import jsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker";
import cssWorker from "monaco-editor/esm/vs/language/css/css.worker?worker";
import htmlWorker from "monaco-editor/esm/vs/language/html/html.worker?worker";
import tsWorker from "monaco-editor/esm/vs/language/typescript/ts.worker?worker";

self.MonacoEnvironment = {
  getWorker(_workerId, label) {
    switch (label) {
      case "json":
        return new jsonWorker();
      case "css":
      case "scss":
      case "less":
        return new cssWorker();
      case "html":
      case "handlebars":
      case "razor":
        return new htmlWorker();
      case "typescript":
      case "javascript":
        return new tsWorker();
      default:
        return new editorWorker();
    }
  },
};

loader.config({ monaco });

const diffColors = (added: string, removed: string) => ({
  "diffEditor.insertedLineBackground": `${added}1f`,
  "diffEditor.insertedTextBackground": `${added}38`,
  "diffEditor.removedLineBackground": `${removed}1f`,
  "diffEditor.removedTextBackground": `${removed}3d`,
  "diffEditorGutter.insertedLineBackground": `${added}2e`,
  "diffEditorGutter.removedLineBackground": `${removed}2e`,
});

monaco.editor.defineTheme("lcdiff-dark", {
  base: "vs-dark",
  inherit: true,
  rules: [
    { token: "keyword", foreground: "c4a7f5" },
    { token: "string", foreground: "8fcfa4" },
    { token: "number", foreground: "e6b87a" },
    { token: "comment", foreground: "7f7f8a" },
    { token: "type", foreground: "8ab8f0" },
  ],
  colors: {
    "editor.background": "#131316",
    "editor.foreground": "#e4e4e7",
    "editorLineNumber.foreground": "#5d5d67",
    "editorLineNumber.activeForeground": "#d4d4d8",
    "editor.lineHighlightBackground": "#1b1b1f",
    "editor.lineHighlightBorder": "#00000000",
    "editorIndentGuide.background1": "#232328",
    "diffEditor.border": "#2a2a2f",
    "diffEditor.diagonalFill": "#26262b",
    "editorOverviewRuler.border": "#00000000",
    "focusBorder": "#00000000",
    ...diffColors("#34d399", "#fb7185"),
  },
});
monaco.editor.defineTheme("lcdiff-light", {
  base: "vs",
  inherit: true,
  rules: [
    { token: "keyword", foreground: "7038c0" },
    { token: "string", foreground: "167347" },
    { token: "number", foreground: "9a5b00" },
    { token: "comment", foreground: "71717a" },
  ],
  colors: {
    "editor.background": "#ffffff",
    "editor.foreground": "#27272a",
    "editorLineNumber.foreground": "#a1a1aa",
    "editorLineNumber.activeForeground": "#3f3f46",
    "editor.lineHighlightBackground": "#f8f8f9",
    "editor.lineHighlightBorder": "#00000000",
    "diffEditor.border": "#e4e4e7",
    "diffEditor.diagonalFill": "#ececef",
    "editorOverviewRuler.border": "#00000000",
    "focusBorder": "#00000000",
    ...diffColors("#10b981", "#f43f5e"),
  },
});
