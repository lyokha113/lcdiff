export const UI_PREFERENCES_STORAGE_KEY = "lcdiff.uiPreferences.v1";

export type ColorPattern = "light" | "dark" | "system";
export type EffectiveColorPattern = "light" | "dark";
export type Toggle = "on" | "off";
export type ResultGrouping = "kind" | "side";
export type DecompilerEngine = "vineflower" | "cfr" | "jdCore" | "jdCoreV0";

export const DEFAULT_EDITOR_FONT_FAMILY = "\"JetBrains Mono Variable\", ui-monospace, monospace";
export const SYSTEM_MONO_FONT_FAMILY = "ui-monospace, monospace";
export const SYSTEM_SANS_FONT_FAMILY = "ui-sans-serif, system-ui, sans-serif";
export const EDITOR_FONT_SIZES = [11, 12, 13, 14, 15, 16, 17, 18, 19, 20] as const;
export type EditorFontSize = (typeof EDITOR_FONT_SIZES)[number];

export interface UiPreferences {
  appearance: {
    colorPattern: ColorPattern;
  };
  editor: {
    fontFamily: string;
    fontSize: EditorFontSize;
    wordWrap: Toggle;
    lineNumbers: Toggle;
    minimap: Toggle;
  };
  misc: {
    search: {
      includeSourceByDefault: boolean;
      resultGrouping: ResultGrouping;
    };
    decompiler: {
      engine: DecompilerEngine;
      ignoreTrimWhitespace: boolean;
    };
    save: {
      backupEnabled: boolean;
    };
    updates: {
      autoCheck: boolean;
    };
  };
}

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  appearance: {
    colorPattern: "dark",
  },
  editor: {
    fontFamily: DEFAULT_EDITOR_FONT_FAMILY,
    fontSize: 13,
    wordWrap: "off",
    lineNumbers: "on",
    minimap: "off",
  },
  misc: {
    search: {
      includeSourceByDefault: false,
      resultGrouping: "kind",
    },
    decompiler: {
      engine: "vineflower",
      ignoreTrimWhitespace: true,
    },
    save: {
      backupEnabled: false,
    },
    updates: {
      autoCheck: true,
    },
  },
};

const COLOR_PATTERNS = ["light", "dark", "system"] as const;
const TOGGLES = ["on", "off"] as const;
const RESULT_GROUPINGS = ["kind", "side"] as const;
const DECOMPILER_ENGINES = ["vineflower", "cfr", "jdCore", "jdCoreV0"] as const;
const BUILT_IN_FONT_FAMILIES = [
  DEFAULT_EDITOR_FONT_FAMILY,
  SYSTEM_MONO_FONT_FAMILY,
  SYSTEM_SANS_FONT_FAMILY,
] as const;

const lightVariables: Record<string, string> = {
  "--background": "#f4f4f5",
  "--foreground": "#18181b",
  "--card": "#ffffff",
  "--card-foreground": "#18181b",
  "--popover": "#ffffff",
  "--popover-foreground": "#18181b",
  "--primary": "#8a5a14",
  "--primary-foreground": "#ffffff",
  "--secondary": "#ececee",
  "--secondary-foreground": "#18181b",
  "--muted": "#ececee",
  "--muted-foreground": "#63636c",
  "--accent": "#e9e9ec",
  "--accent-foreground": "#18181b",
  "--destructive": "oklch(0.55 0.19 25)",
  "--border": "#dfdfe3",
  "--input": "#d4d4d8",
  "--ring": "rgb(138 90 20 / 40%)",
  "--ink-0": "#f4f4f5",
  "--ink-1": "#ffffff",
  "--ink-2": "#f1f1f3",
  "--ink-3": "#e4e4e7",
  "--line": "#dfdfe3",
  "--line-soft": "#ebebee",
  "--text-0": "#18181b",
  "--text-1": "#3f3f46",
  "--text-2": "#63636c",
  "--brass": "#8a5a14",
  "--brass-dim": "#744a0e",
  "--st-diff": "#a15c00",
  "--st-only": "#1d63b8",
  "--st-same": "#167347",
  "--danger": "#c92a2a",
  "--status-diff-text": "#925400",
  "--status-diff-bg": "#fdf0d5",
  "--status-meta-text": "#1d5fae",
  "--status-meta-bg": "#e4effc",
  "--status-left-text": "#b4234a",
  "--status-left-bg": "#fde8ed",
  "--status-right-text": "#0b7a52",
  "--status-right-bg": "#dcf6ea",
  "--tree-hover-bg": "#dce5ee",
  "--tree-selected-bg": "#ececee",
  "--tree-gap-stripe-a": "rgba(23, 33, 43, 0.035)",
  "--tree-gap-stripe-b": "rgba(23, 33, 43, 0.075)",
  "--drawer-surface": "#ffffff",
  "--drawer-border": "#dfdfe3",
  "--drawer-shadow": "-1.4rem 0 3rem rgba(68, 84, 100, 0.18), 0 1rem 3rem rgba(68, 84, 100, 0.10), inset 0 1px rgba(255, 255, 255, 0.9)",
  "--drawer-backdrop-filter": "none",
  "--preference-control-bg": "#ffffff",
  "--preference-control-border": "#d4d4d8",
  "--preference-control-hover": "#f1f1f3",
};

const darkVariables: Record<string, string> = {
  "--background": "#0b0b0d",
  "--foreground": "#fafafa",
  "--card": "#131316",
  "--card-foreground": "#fafafa",
  "--popover": "#18181b",
  "--popover-foreground": "#fafafa",
  "--primary": "#d9b066",
  "--primary-foreground": "#2b2110",
  "--secondary": "#27272b",
  "--secondary-foreground": "#fafafa",
  "--muted": "#202024",
  "--muted-foreground": "#a1a1aa",
  "--accent": "#27272b",
  "--accent-foreground": "#fafafa",
  "--destructive": "oklch(0.66 0.18 22)",
  "--border": "#2a2a2f",
  "--input": "#34343a",
  "--ring": "rgb(217 176 102 / 45%)",
  "--ink-0": "#0b0b0d",
  "--ink-1": "#131316",
  "--ink-2": "#1c1c20",
  "--ink-3": "#27272b",
  "--line": "#2a2a2f",
  "--line-soft": "#212125",
  "--text-0": "#fafafa",
  "--text-1": "#c3c3ca",
  "--text-2": "#8b8b95",
  "--brass": "#d9b066",
  "--brass-dim": "#b8944f",
  "--st-diff": "#e6b766",
  "--st-only": "#84a9e0",
  "--st-same": "#7fc69a",
  "--danger": "#ef9a9a",
  "--status-diff-text": "#f0bd62",
  "--status-diff-bg": "#33270f",
  "--status-meta-text": "#8ab8f0",
  "--status-meta-bg": "#182a42",
  "--status-left-text": "#fb8ba0",
  "--status-left-bg": "#3a1a22",
  "--status-right-text": "#5fd6a4",
  "--status-right-bg": "#10301f",
  "--tree-hover-bg": "rgba(255, 255, 255, 0.04)",
  "--tree-selected-bg": "#27272b",
  "--tree-gap-stripe-a": "rgba(255, 255, 255, 0.02)",
  "--tree-gap-stripe-b": "rgba(255, 255, 255, 0.05)",
  "--drawer-surface": "#131316",
  "--drawer-border": "#2a2a2f",
  "--drawer-shadow": "-2rem 0 5rem color-mix(in oklab, black 54%, transparent), inset 0 1px color-mix(in oklab, white 5%, transparent)",
  "--drawer-backdrop-filter": "none",
  "--preference-control-bg": "var(--ink-0)",
  "--preference-control-border": "var(--line)",
  "--preference-control-hover": "var(--ink-2)",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function enumValue<const T extends readonly (number | string)[]>(
  value: unknown,
  allowed: T,
  fallback: T[number],
): T[number] {
  return allowed.includes(value as T[number]) ? (value as T[number]) : fallback;
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

function isBuiltInFontFamily(value: string): boolean {
  return BUILT_IN_FONT_FAMILIES.includes(value as (typeof BUILT_IN_FONT_FAMILIES)[number]);
}

function normalizeFontFamily(value: unknown, availableFonts?: readonly string[]): string {
  const candidate = stringValue(value, DEFAULT_EDITOR_FONT_FAMILY);
  if (availableFonts === undefined) {
    return candidate;
  }
  if (isBuiltInFontFamily(candidate) || availableFonts.includes(candidate)) {
    return candidate;
  }
  return DEFAULT_EDITOR_FONT_FAMILY;
}

function quoteCssFontFamilyName(family: string): string {
  return `"${family.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}

export function editorFontAlias(fontFamily: string): string {
  return `LCDiff Editor Font ${fontFamily}`;
}

export function editorFontFamilyForCss(fontFamily: string): string {
  const normalized = stringValue(fontFamily, DEFAULT_EDITOR_FONT_FAMILY);
  if (isBuiltInFontFamily(normalized)) {
    return normalized;
  }
  return `${quoteCssFontFamilyName(editorFontAlias(normalized))}, ${quoteCssFontFamilyName(normalized)}, ui-monospace, monospace`;
}

function migrateOldFontFamily(typography: Record<string, unknown>): string | undefined {
  if (typography.editorFont === "systemMono") {
    return SYSTEM_MONO_FONT_FAMILY;
  }
  if (typography.editorFont === "jetbrainsMono") {
    return DEFAULT_EDITOR_FONT_FAMILY;
  }
  return undefined;
}

export function normalizeUiPreferences(
  raw: unknown,
  availableFonts?: readonly string[],
): UiPreferences {
  const input = isRecord(raw) ? raw : {};
  const appearance = isRecord(input.appearance) ? input.appearance : {};
  const editor = isRecord(input.editor) ? input.editor : {};
  const typography = isRecord(input.typography) ? input.typography : {};
  const misc = isRecord(input.misc) ? input.misc : {};
  const oldSearch = isRecord(input.search) ? input.search : {};
  const search = isRecord(misc.search) ? misc.search : oldSearch;
  const decompiler = isRecord(misc.decompiler) ? misc.decompiler : {};
  const save = isRecord(misc.save) ? misc.save : {};
  const updates = isRecord(misc.updates) ? misc.updates : {};

  const oldColorPattern =
    appearance.colorMode === "light" || appearance.colorMode === "dark"
      ? appearance.colorMode
      : undefined;

  return {
    appearance: {
      colorPattern: enumValue(
        appearance.colorPattern ?? oldColorPattern,
        COLOR_PATTERNS,
        DEFAULT_UI_PREFERENCES.appearance.colorPattern,
      ),
    },
    editor: {
      fontFamily: normalizeFontFamily(
        editor.fontFamily ?? migrateOldFontFamily(typography),
        availableFonts,
      ),
      fontSize: enumValue(
        editor.fontSize ?? typography.editorScale,
        EDITOR_FONT_SIZES,
        DEFAULT_UI_PREFERENCES.editor.fontSize,
      ),
      wordWrap: enumValue(editor.wordWrap, TOGGLES, DEFAULT_UI_PREFERENCES.editor.wordWrap),
      lineNumbers: enumValue(
        editor.lineNumbers,
        TOGGLES,
        DEFAULT_UI_PREFERENCES.editor.lineNumbers,
      ),
      minimap: enumValue(editor.minimap, TOGGLES, DEFAULT_UI_PREFERENCES.editor.minimap),
    },
    misc: {
      search: {
        includeSourceByDefault: booleanValue(
          search.includeSourceByDefault,
          DEFAULT_UI_PREFERENCES.misc.search.includeSourceByDefault,
        ),
        resultGrouping: enumValue(
          search.resultGrouping,
          RESULT_GROUPINGS,
          DEFAULT_UI_PREFERENCES.misc.search.resultGrouping,
        ),
      },
      decompiler: {
        engine: enumValue(
          decompiler.engine,
          DECOMPILER_ENGINES,
          DEFAULT_UI_PREFERENCES.misc.decompiler.engine,
        ),
        ignoreTrimWhitespace: booleanValue(
          decompiler.ignoreTrimWhitespace,
          DEFAULT_UI_PREFERENCES.misc.decompiler.ignoreTrimWhitespace,
        ),
      },
      save: {
        backupEnabled: booleanValue(
          save.backupEnabled,
          DEFAULT_UI_PREFERENCES.misc.save.backupEnabled,
        ),
      },
      updates: {
        autoCheck: booleanValue(
          updates.autoCheck,
          DEFAULT_UI_PREFERENCES.misc.updates.autoCheck,
        ),
      },
    },
  };
}

export function mergeUiPreferences(raw: unknown): UiPreferences {
  return normalizeUiPreferences(raw);
}

export function loadUiPreferences(): UiPreferences {
  try {
    const raw = localStorage.getItem(UI_PREFERENCES_STORAGE_KEY);
    return normalizeUiPreferences(raw ? JSON.parse(raw) : undefined);
  } catch {
    return normalizeUiPreferences(undefined);
  }
}

export function saveUiPreferences(preferences: UiPreferences): void {
  localStorage.setItem(
    UI_PREFERENCES_STORAGE_KEY,
    JSON.stringify(normalizeUiPreferences(preferences)),
  );
}

export function effectiveColorPattern(
  colorPattern: ColorPattern,
  systemPrefersDark: boolean,
): EffectiveColorPattern {
  if (colorPattern === "system") {
    return systemPrefersDark ? "dark" : "light";
  }
  return colorPattern;
}

export function variablesForEffectiveColorPattern(
  effectivePattern: EffectiveColorPattern,
): Record<string, string> {
  return effectivePattern === "light" ? lightVariables : darkVariables;
}

export function applyPreferencesToRoot(
  root: HTMLElement,
  preferences: UiPreferences,
  systemPrefersDark: boolean,
): void {
  const normalizedPreferences = normalizeUiPreferences(preferences);
  const effectivePattern = effectiveColorPattern(
    normalizedPreferences.appearance.colorPattern,
    systemPrefersDark,
  );

  root.dataset.colorPattern = normalizedPreferences.appearance.colorPattern;
  root.dataset.effectiveColorPattern = effectivePattern;
  delete root.dataset.colorMode;
  delete root.dataset.theme;
  delete root.dataset.density;
  delete root.dataset.radius;
  delete root.dataset.motion;
  delete root.dataset.iconLabels;
  delete root.dataset.drawerWidth;
  delete root.dataset.searchResultsDensity;

  for (const [name, value] of Object.entries(variablesForEffectiveColorPattern(effectivePattern))) {
    root.style.setProperty(name, value);
  }

  root.style.removeProperty("--font-sans");
  root.style.removeProperty("--font-tree");
  root.style.removeProperty("--font-mono");
  root.style.removeProperty("--lcdiff-ui-font-size");
  root.style.removeProperty("--lcdiff-tree-font-size");
  root.style.removeProperty("--lcdiff-editor-font-size");
}
