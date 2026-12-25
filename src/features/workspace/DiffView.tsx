import Editor, { DiffEditor, type DiffOnMount, type OnMount } from "@monaco-editor/react";
import type { editor } from "monaco-editor";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { editorFontFamilyForCss, type EffectiveColorPattern, type UiPreferences } from "@/features/preferences/preferences";
import type { ComparePair, ContentFilter, EntryPreview, Mode, Side } from "@/lib/types";
import type { TempMergeSessionSummary } from "@/ipc/types";

export function pairHasClass(pair?: ComparePair) {
  return pair?.left?.kind === "class" || pair?.right?.kind === "class";
}

export interface DiffEditableSides {
  left: boolean;
  right: boolean;
}

interface DiffViewProps {
  mode: Mode;
  selected?: ComparePair;
  preview: Partial<Record<Side, EntryPreview>>;
  /** Unsaved text of the shown entry, displayed instead of the bytes on disk. */
  drafts?: Partial<Record<Side, string>>;
  /** A save is running: what is typed now could not be staged. */
  saving?: boolean;
  preferences: UiPreferences;
  effectiveColorPattern: EffectiveColorPattern;
  ignoreTrimWhitespace: boolean;
  contentFilter: ContentFilter;
  onContentFilterChange: (filter: ContentFilter) => void;
  onCopy: (from: Side, to: Side) => void;
  onEditorMount: OnMount;
  onDiffMount: DiffOnMount;
  editable: boolean;
  editValue: string;
  onEditChange: (value: string | undefined) => void;
  onEditBlur: (content: string) => void;
  fileMerge: boolean;
  entryCopyEnabled?: boolean;
  diffEditableSides: DiffEditableSides;
  hunkMerge: boolean;
  onDiffEditEither: (side: Side, content: string) => void;
  onTakeAll: (target: Side) => void;
  onMoveHunk: (target: Side) => void;
  tempSession?: TempMergeSessionSummary;
  tempBusy?: boolean;
  onCopyToTemp?: (sourceSide: Side) => void;
  onMergeAllToTemp?: (sourceSide: Side) => void;
  diffNavigator?: DiffNavigatorProps;
  fileNavigator?: DiffNavigatorProps;
  /** An edit the backend refused because the text on disk moved under it. */
  staleEdit?: { entryPath: string | null; reason: string } | null;
  onStaleReload?: () => void;
  onStaleDismiss?: () => void;
}

interface DiffNavigatorProps {
  current: number;
  total: number;
  canGoPrevious: boolean;
  canGoNext: boolean;
  onPrevious: () => void;
  onNext: () => void;
}

const emptyDiffNavigator: DiffNavigatorProps = {
  current: 0,
  total: 0,
  canGoPrevious: false,
  canGoNext: false,
  onPrevious: () => {},
  onNext: () => {},
};

export function DiffView({
  mode, selected, preview, drafts = {}, saving = false, preferences, effectiveColorPattern, ignoreTrimWhitespace,
  contentFilter, onContentFilterChange,
  onCopy, onEditorMount, onDiffMount,
  editable, editValue, onEditChange, onEditBlur,
  fileMerge, entryCopyEnabled = true, diffEditableSides, hunkMerge, onDiffEditEither, onTakeAll, onMoveHunk,
  tempSession, tempBusy = false, onCopyToTemp, onMergeAllToTemp,
  diffNavigator = emptyDiffNavigator,
  fileNavigator,
  staleEdit,
  onStaleReload = () => {},
  onStaleDismiss = () => {},
}: DiffViewProps) {
  const editableSidesRef = useRef(diffEditableSides);
  const onDiffEditEitherRef = useRef(onDiffEditEither);
  editableSidesRef.current = diffEditableSides;
  onDiffEditEitherRef.current = onDiffEditEither;

  // What the panes load, fixed until another entry or preview is shown: typing
  // changes the drafts, and feeding that back would reset the cursor on each key.
  const loadedText = useMemo(
    () => {
      const textOf = (side: Side) =>
        preview[side] ? drafts[side] ?? preview[side].content : "";
      return { left: textOf("left"), right: textOf("right"), single: editable ? editValue : textOf("left") };
    },
    [mode, selected?.path, preview.left, preview.right],
  );
  const loadedTextRef = useRef(loadedText);
  loadedTextRef.current = loadedText;
  const diffEditorRef = useRef<editor.IStandaloneDiffEditor | undefined>(undefined);
  const viewEditorRef = useRef<editor.IStandaloneCodeEditor | undefined>(undefined);
  // The wrapper swaps text with an ordinary edit, which would look like typing. Layout
  // effects run before its effects and ours run after them, so ignore edits in between.
  const loadingRef = useRef(false);
  const loadPanes = () => {
    const { left, right, single } = loadedTextRef.current;
    diffEditorRef.current?.getOriginalEditor().setValue(left);
    diffEditorRef.current?.getModifiedEditor().setValue(right);
    viewEditorRef.current?.setValue(single);
  };
  useLayoutEffect(() => {
    loadingRef.current = true;
  }, [loadedText]);
  useEffect(() => {
    // setValue also takes over the line endings and drops the other entry's undo steps.
    loadPanes();
    loadingRef.current = false;
  }, [loadedText]);

  const monacoTheme = effectiveColorPattern === "light" ? "lcdiff-light" : "lcdiff-dark";
  const editorFontFamily = editorFontFamilyForCss(preferences.editor.fontFamily);
  const editorOptions: editor.IEditorConstructionOptions = {
    fontFamily: editorFontFamily,
    fontSize: preferences.editor.fontSize,
    fontLigatures: true,
    minimap: preferences.editor.minimap === "on"
      ? { enabled: true, side: "right", size: "proportional", showSlider: "mouseover" }
      : { enabled: false },
    wordWrap: preferences.editor.wordWrap,
    lineNumbers: preferences.editor.lineNumbers,
    automaticLayout: true,
  };
  const legacyRouteDisabled = (target: Side) => Boolean(
    tempSession && (tempBusy || tempSession.targetSide !== target),
  );

  const renderCopyButton = (target: Side) => {
    const source: Side = target === "left" ? "right" : "left";
    const arrow = target === "left" ? "←" : "→";
    const sourceEntry = selected?.[source];
    const tooltip = fileMerge
      ? `Copy the entire ${source} file onto the ${target} (saved bytes on disk, ignores unsaved edits)`
      : `Copy ${source} entry to ${target}`;

    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span>
            <Button
              variant="outline"
              size="sm"
              aria-label={`Copy file to ${target}`}
              disabled={!entryCopyEnabled || !sourceEntry || sourceEntry.kind === "directory" || legacyRouteDisabled(target)}
              onClick={() => { if (!legacyRouteDisabled(target)) onCopy(source, target); }}
            >
              Copy file {arrow}
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent><p>{tooltip}</p></TooltipContent>
      </Tooltip>
    );
  };

  const renderTakeAllButton = (target: Side) => {
    const source = target === "left" ? "right" : "left";
    const arrow = target === "left" ? "←" : "→";
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="outline" size="sm" aria-label={`Take all into ${target}`} disabled={legacyRouteDisabled(target)} onClick={() => { if (!legacyRouteDisabled(target)) onTakeAll(target); }}>
            Take all {arrow}
          </Button>
        </TooltipTrigger>
        <TooltipContent><p>Replace the {target} pane with the {source} pane's current content (includes unsaved edits)</p></TooltipContent>
      </Tooltip>
    );
  };

  const renderMoveHunkButton = (target: Side) => {
    const source = target === "left" ? "right" : "left";
    const arrow = target === "left" ? "←" : "→";
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="outline" size="sm" aria-label={`Move hunk into ${target}`} disabled={legacyRouteDisabled(target)} onClick={() => { if (!legacyRouteDisabled(target)) onMoveHunk(target); }}>
            Move hunk {arrow}
          </Button>
        </TooltipTrigger>
        <TooltipContent><p>{fileMerge
          ? `Move the change at the cursor into the ${target} pane and remove it from the ${source}`
          : `Copy the change at the cursor into the ${target} pane`}</p></TooltipContent>
      </Tooltip>
    );
  };

  const renderDiffNavigator = () => {
    if (mode !== "compare") return null;
    return (
      <div className="diff-navigator" role="group" aria-label="Diff block navigation">
        <Button variant="outline" size="sm" aria-label="Previous diff block" disabled={!diffNavigator.canGoPrevious} onClick={diffNavigator.onPrevious}>↑</Button>
        <span className="diff-navigator__count" aria-label="Current diff block">{diffNavigator.current}/{diffNavigator.total}</span>
        <Button variant="outline" size="sm" aria-label="Next diff block" disabled={!diffNavigator.canGoNext} onClick={diffNavigator.onNext}>↓</Button>
      </div>
    );
  };

  const renderContentLineFilter = () => {
    if (mode !== "compare") return null;
    const options: Array<{
      value: ContentFilter;
      label: string;
      ariaLabel: string;
    }> = [
      { value: "all", label: "All", ariaLabel: "Show all content lines" },
      { value: "diff", label: "Differences", ariaLabel: "Show differences only" },
    ];

    return (
      <div className="content-line-filter" role="group" aria-label="Content line filter">
        {options.map(({ value, label, ariaLabel }) => (
          <Button
            key={value}
            variant={contentFilter === value ? "secondary" : "ghost"}
            size="sm"
            aria-label={ariaLabel}
            aria-pressed={contentFilter === value}
            onClick={() => onContentFilterChange(value)}
          >
            {label}
          </Button>
        ))}
      </div>
    );
  };

  const renderTempMergeActions = () => {
    if (mode !== "compare" || !tempSession) return null;
    const sourceSide: Side = tempSession.targetSide === "left" ? "right" : "left";
    const sourceEntry = selected?.[sourceSide];
    const canCopySelected = !tempBusy && !!sourceEntry && sourceEntry.kind !== "directory";

    return (
      <div className="temp-merge-actions" role="group" aria-label="Temporary merge actions">
        <Button
          variant="outline"
          size="sm"
          disabled={!canCopySelected}
          onClick={() => onCopyToTemp?.(sourceSide)}
        >
          Copy selected -&gt; temp
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={tempBusy}
          onClick={() => onMergeAllToTemp?.(sourceSide)}
        >
          Merge all -&gt; temp
        </Button>
      </div>
    );
  };

  return (
    <div className="editor-panel">
      {staleEdit && (
        <div className="stale-edit-bar" role="alert">
          <span>{staleEdit.reason}</span>
          <div className="stale-edit-actions">
            {staleEdit.entryPath && (
              <Button variant="outline" size="sm" onClick={onStaleReload}>Reload from disk</Button>
            )}
            <Button variant="ghost" size="sm" onClick={onStaleDismiss}>
              {staleEdit.entryPath ? "Keep editing" : "Dismiss"}
            </Button>
          </div>
        </div>
      )}
      {mode === "compare" && (
        <div className="merge-actions">
          <div className="pane-actions pane-actions-left" role="group" aria-label="Actions into left pane">
            {renderCopyButton("left")}
            {hunkMerge && renderTakeAllButton("left")}
            {hunkMerge && renderMoveHunkButton("left")}
          </div>
          <div className="diff-toolbar-center">
            {renderTempMergeActions()}
            {renderContentLineFilter()}
            {renderDiffNavigator()}
            {fileNavigator && (
              <div className="diff-navigator" role="group" aria-label="File navigation">
                <Button variant="outline" size="sm" aria-label="Previous file" disabled={!fileNavigator.canGoPrevious} onClick={fileNavigator.onPrevious}>‹</Button>
                <span className="diff-navigator__count" aria-label="Current file">File {fileNavigator.current}/{fileNavigator.total}</span>
                <Button variant="outline" size="sm" aria-label="Next file" disabled={!fileNavigator.canGoNext} onClick={fileNavigator.onNext}>›</Button>
              </div>
            )}
          </div>
          <div className="pane-actions pane-actions-right" role="group" aria-label="Actions into right pane">
            {hunkMerge && renderMoveHunkButton("right")}
            {hunkMerge && renderTakeAllButton("right")}
            {renderCopyButton("right")}
          </div>
        </div>
      )}
      <div className="editors">
        {(preview.left?.details || preview.right?.details) && (
          <p className="preview-details">
            {preview.left?.details && `LEFT: ${preview.left.details}`}
            {preview.left?.details && preview.right?.details && " · "}
            {preview.right?.details && `RIGHT: ${preview.right.details}`}
          </p>
        )}
        {mode === "compare" || mode === "text" ? (
          <DiffEditor
            height="100%"
            originalModelPath="inmemory://lcdiff/compare/original"
            modifiedModelPath="inmemory://lcdiff/compare/modified"
            keepCurrentOriginalModel
            keepCurrentModifiedModel
            language={preview.left?.language ?? preview.right?.language ?? "plaintext"}
            original={loadedText.left}
            modified={loadedText.right}
            theme={monacoTheme}
            options={{
              ...editorOptions,
              originalEditable: diffEditableSides.left && !saving,
              readOnly: !diffEditableSides.right || saving,
              renderMarginRevertIcon: hunkMerge,
              renderSideBySide: true,
              useInlineViewWhenSpaceIsLimited: false,
              ignoreTrimWhitespace,
              hideUnchangedRegions:
                mode === "compare" && contentFilter === "diff"
                  ? { enabled: true, contextLineCount: 3 }
                  : { enabled: false },
            }}
            onMount={(editor, monaco) => {
              // The kept models can still hold the text of an earlier comparison.
              diffEditorRef.current = editor;
              loadPanes();
              onDiffMount(editor, monaco);
              const orig = editor.getOriginalEditor();
              const mod = editor.getModifiedEditor();
              const d1 = orig.onDidChangeModelContent((event) => {
                if (!loadingRef.current && !event.isFlush && editableSidesRef.current.left) {
                  onDiffEditEitherRef.current("left", orig.getValue());
                }
              });
              const d2 = mod.onDidChangeModelContent((event) => {
                if (!loadingRef.current && !event.isFlush && editableSidesRef.current.right) {
                  onDiffEditEitherRef.current("right", mod.getValue());
                }
              });
              editor.onDidDispose(() => {
                d1.dispose();
                d2.dispose();
                if (diffEditorRef.current === editor) diffEditorRef.current = undefined;
              });
            }}
          />
        ) : (
          <Editor
            height="100%"
            language={preview.left?.language ?? "plaintext"}
            value={editable ? editValue : (preview.left?.content ?? "")}
            theme={monacoTheme}
            options={{ ...editorOptions, readOnly: !editable || saving }}
            onChange={(value, event) => {
              if (!editable || event.isFlush) return;
              onEditChange(value);
            }}
            onMount={(editor, monaco) => {
              viewEditorRef.current = editor;
              editor.onDidDispose(() => {
                if (viewEditorRef.current === editor) viewEditorRef.current = undefined;
              });
              onEditorMount(editor, monaco);
              editor.onDidBlurEditorText(() => editable && onEditBlur(editor.getValue()));
            }}
          />
        )}
      </div>
    </div>
  );
}
