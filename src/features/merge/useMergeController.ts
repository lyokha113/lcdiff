import {
  clearStaged as clearStagedCommand,
  commitMerge,
  commitView,
  stageCopy,
  stageViewWrite,
  stageWrite,
  unstage as unstageCommand,
  unstageViewWrite,
} from "@/ipc/commands";
import type {
  ArchiveSummary,
  ComparePair,
  EntryPreview,
  Mode,
  Side,
  StagedEntry,
  ViewSource,
} from "@/lib/types";
import type { WorkspaceMergeEditorPort } from "@/features/workspace/useWorkspaceController";
import { moveHunk } from "./textMerge";
import {
  beginStagingOperation,
  fileStagingKey,
  invalidateStagingOperations,
  isCurrentStagingOperation,
  sameText,
  stagingEntryPath,
  viewStagingKey,
} from "./staging";
import { useCallback, useMemo, useRef, useState } from "react";

export interface MergeControllerContext {
  mode: Mode;
  activeViewSource: ViewSource | undefined;
  selected: ComparePair | undefined;
  preview: Partial<Record<Side, EntryPreview>>;
  archives: Partial<Record<Side, ArchiveSummary>>;
  backupEnabled: boolean;
  isFileMerge: boolean;
  isTextMerge: boolean;
  openPath(side: Side, path: string, confirmed?: boolean): Promise<string | undefined>;
  loadViewPairs(sourceId: string): Promise<ComparePair[]>;
  inspectViewEntry(pair: ComparePair, force?: boolean): Promise<EntryPreview | undefined>;
  applySavedViewEdits(sourceId: string, saved: Record<string, string>): void;
}

export interface MergeControllerOptions {
  getContext(): MergeControllerContext;
  editor: WorkspaceMergeEditorPort;
  onMessage(message: string): void;
}

const SIGNED_CONFIRMATION_REQUIRED = "signed archive confirmation is required before save";

// A copy replaces the whole entry in the backend plan, an earlier edit included.
function withCopies(
  entries: Record<string, StagedEntry>,
  side: Side,
  paths: string[],
): Record<string, StagedEntry> {
  const next = { ...entries };
  for (const path of paths) {
    delete next[fileStagingKey(side, path)];
    next[path] = { side, kind: "copy" };
  }
  return next;
}

export function useMergeController({
  getContext,
  editor,
  onMessage,
}: MergeControllerOptions) {
  const [stagedEntries, setStagedEntries] = useState<Record<string, StagedEntry>>({});
  const stagedTarget = Object.values(stagedEntries).at(-1)?.side;
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [signedSavePrompt, setSignedSavePrompt] = useState<Side>();
  const [suppressSignedWarningForFile, setSuppressSignedWarningForFile] = useState(false);
  const [signedWarningSuppressions, setSignedWarningSuppressions] = useState<
    Record<string, boolean>
  >({});
  const editStageGenerationRef = useRef(0);
  // entryPath is null for a failure the editor cannot reload its way out of, such
  // as a refused commit: the bar then carries the message and a dismiss only.
  const [staleEdit, setStaleEdit] = useState<{ entryPath: string | null; reason: string } | null>(null);
  const stagedEntriesRef = useRef(stagedEntries);
  stagedEntriesRef.current = stagedEntries;

  // One bar per entry: a keystroke storm must not re-render it every time.
  const reportStaleEdit = useCallback((entryPath: string | null, reason: string) => {
    setStaleEdit((current) => (
      current?.entryPath === entryPath ? current : { entryPath, reason }
    ));
  }, []);

  const dismissStaleEdit = useCallback(() => setStaleEdit(null), []);

  // The backend clears its plan when a save commits, so work staged meanwhile would
  // be saved or dropped without the UI knowing which.
  const refuseWhileSaving = useCallback(() => {
    if (savingRef.current) onMessage("Wait for the save to finish before changing anything else.");
    return savingRef.current;
  }, [onMessage]);

  const copy = useCallback(async (
    from: Side,
    to: Side,
    pair = getContext().selected,
  ) => {
    if (!pair || refuseWhileSaving()) return;
    try {
      await stageCopy(from, to, pair.path);
      setStagedEntries((current) => withCopies(current, to, [pair.path]));
      onMessage(`Staged ${pair.path}: ${from} -> ${to}`);
    } catch (error) {
      onMessage(String(error));
    }
  }, [getContext, onMessage, refuseWhileSaving]);

  // Bulk copy stages every path and merges the staged entries once, so a
  // selection of two hundred files costs one re-render instead of two hundred.
  // A path that fails is reported and skipped: staged entries are per-file, so
  // there is nothing to roll back.
  const copyMany = useCallback(async (from: Side, to: Side, paths: string[]) => {
    if (!paths.length || refuseWhileSaving()) return;
    const copied: string[] = [];
    let failure = "";
    for (const path of paths) {
      try {
        await stageCopy(from, to, path);
        copied.push(path);
      } catch (error) {
        failure ||= String(error);
      }
    }
    const staged = copied.length;
    if (staged) setStagedEntries((current) => withCopies(current, to, copied));
    onMessage(staged === paths.length
      ? `Staged ${staged} ${staged === 1 ? "file" : "files"} → ${to}`
      : `Staged ${staged} of ${paths.length} files → ${to}${failure ? `; ${failure}` : ""}`);
  }, [onMessage, refuseWhileSaving]);

  const commitStaged = useCallback(async (targetSide: Side, signedConfirmed = false) => {
    const context = getContext();
    if (context.mode === "single") {
      if (!context.activeViewSource) return;
      const sourceId = context.activeViewSource.id;
      try {
        const result = await commitView(
          sourceId,
          context.backupEnabled,
        );
        context.applySavedViewEdits(sourceId, Object.fromEntries(
          Object.entries(stagedEntriesRef.current).flatMap(([key, entry]) =>
            entry.content === undefined ? [] : [[stagingEntryPath(key), entry.content]]),
        ));
        setStagedEntries({});
        await context.loadViewPairs(sourceId);
        // The user may have moved on, for example with "Save and continue".
        const current = getContext();
        if (
          current.mode === "single" &&
          current.activeViewSource?.id === sourceId &&
          current.selected
        ) {
          await current.inspectViewEntry(current.selected, true);
        }
        setStaleEdit(null);
        onMessage(
          `Saved ${result.copiedEntries} entries to ${result.rewrittenPath}`,
        );
      } catch (error) {
        reportStaleEdit(null, String(error));
        onMessage(String(error));
      }
      return;
    }
    if (context.isFileMerge) {
      const dirty = (["left", "right"] as Side[]).filter((side) =>
        Object.values(stagedEntries).some((entry) => entry.side === side),
      );
      try {
        for (const side of dirty) {
          await commitMerge(side, context.backupEnabled, false);
          setStagedEntries((current) => Object.fromEntries(
            Object.entries(current).filter(([, entry]) => entry.side !== side),
          ));
        }
        for (const side of dirty) {
          const path = context.archives[side]?.path;
          if (path) await context.openPath(side, path, true);
        }
        setStaleEdit(null);
        onMessage(
          `Saved ${dirty.length} file change${dirty.length === 1 ? "" : "s"}.`,
        );
      } catch (error) {
        reportStaleEdit(null, String(error));
        onMessage(String(error));
      }
      return;
    }
    try {
      const signed = context.archives[targetSide]?.metadata.signed ?? false;
      const signedPath = context.archives[targetSide]?.path ?? "";
      const confirmed = signedConfirmed || signedWarningSuppressions[signedPath] === true;
      if (signed && !confirmed) {
        setSuppressSignedWarningForFile(false);
        setSignedSavePrompt(targetSide);
        return;
      }
      const result = await commitMerge(
        targetSide,
        context.backupEnabled,
        confirmed,
      );
      setStagedEntries({});
      const saveMessage =
        `Saved ${result.copiedEntries} entries to ${result.rewrittenPath}` +
        (result.signatureInvalidated
          ? " (signed archive is now invalid)"
          : "");
      const reloadError = await context.openPath(
        targetSide,
        result.rewrittenPath,
        true,
      );
      onMessage(
        reloadError ? `${saveMessage}; reload failed: ${reloadError}` : saveMessage,
      );
    } catch (error) {
      // Only the backend knows that the change goes into a signed JAR inside this one.
      if (String(error).includes(SIGNED_CONFIRMATION_REQUIRED)) {
        setSuppressSignedWarningForFile(false);
        setSignedSavePrompt(targetSide);
        return;
      }
      onMessage(String(error));
    }
  }, [getContext, onMessage, reportStaleEdit, signedWarningSuppressions, stagedEntries]);

  const save = useCallback(async (targetSide: Side, signedConfirmed = false) => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      await commitStaged(targetSide, signedConfirmed);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [commitStaged]);

  const confirmSignedSave = useCallback(() => {
    const targetSide = signedSavePrompt;
    if (!targetSide) return;
    const signedPath = getContext().archives[targetSide]?.path;
    if (suppressSignedWarningForFile && signedPath) {
      setSignedWarningSuppressions((current) => ({
        ...current,
        [signedPath]: true,
      }));
    }
    setSignedSavePrompt(undefined);
    void save(targetSide, true);
  }, [getContext, save, signedSavePrompt, suppressSignedWarningForFile]);

  const clearStaged = useCallback(async () => {
    invalidateStagingOperations(editStageGenerationRef);
    await clearStagedCommand();
    setStagedEntries({});
    setStaleEdit(null);
    editor.resetToLoadedPreview();
    onMessage("Cleared unsaved changes.");
  }, [editor, onMessage]);

  const clearStagedForSide = useCallback(async (side: Side) => {
    invalidateStagingOperations(editStageGenerationRef);
    const entries = Object.entries(stagedEntriesRef.current)
      .filter(([, entry]) => entry.side === side);
    const paths = [...new Set(entries.map(([key]) => stagingEntryPath(key)))];
    const cleared = new Set<string>();
    try {
      for (const entryPath of paths) {
        await unstageCommand(entryPath, side);
        cleared.add(entryPath);
      }
    } catch (error) {
      const next = Object.fromEntries(
        Object.entries(stagedEntriesRef.current).filter(([key, entry]) => (
          entry.side !== side || !cleared.has(stagingEntryPath(key))
        )),
      );
      stagedEntriesRef.current = next;
      setStagedEntries(next);
      onMessage(String(error));
      return false;
    }
    const next = Object.fromEntries(
      Object.entries(stagedEntriesRef.current).filter(([, entry]) => entry.side !== side),
    );
    stagedEntriesRef.current = next;
    setStagedEntries(next);
    editor.resetToLoadedPreview();
    onMessage("Cleared staged changes for the temporary target.");
    return true;
  }, [editor, onMessage]);

  const projectTempStaged = useCallback((targetSide: Side, entryPaths: string[]) => {
    setStagedEntries((current) => {
      const stagedPaths = new Set(entryPaths);
      const next = Object.fromEntries(
        Object.entries(current).filter(([key, entry]) => (
          entry.side !== targetSide || !stagedPaths.has(stagingEntryPath(key))
        )),
      );
      for (const entryPath of entryPaths) {
        next[entryPath] = { side: targetSide, kind: "copy" };
      }
      return next;
    });
  }, []);

  const resetStagedProjection = useCallback(() => {
    invalidateStagingOperations(editStageGenerationRef);
    setStagedEntries({});
    editor.resetToLoadedPreview();
  }, [editor]);

  const unstage = useCallback(async (key: string) => {
    try {
      const context = getContext();
      const entry = stagedEntries[key];
      const bare = stagingEntryPath(key);
      if (context.mode === "single" && context.activeViewSource) {
        await unstageViewWrite(context.activeViewSource.id, bare);
      } else {
        await unstageCommand(bare, entry?.side);
      }
      setStagedEntries((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
      const shown = getContext();
      if (entry?.kind === "edit" && shown.selected?.path === bare) {
        const content = shown.preview[entry.side]?.content ?? "";
        if (shown.mode === "single" || !editor.setSideContent(entry.side, content)) {
          editor.resetToLoadedPreview();
        }
      }
      onMessage(`Unstaged ${bare}.`);
    } catch (error) {
      onMessage(String(error));
    }
  }, [editor, getContext, onMessage, stagedEntries]);

  const stageEdit = useCallback(async (
    entryPath: string,
    content: string,
    sourceId: string,
    model: EntryPreview,
  ) => {
    if (refuseWhileSaving()) return;
    const context = getContext();
    if (
      model.path !== entryPath ||
      context.activeViewSource?.id !== sourceId ||
      context.selected?.path !== entryPath ||
      context.preview.left !== model
    ) {
      // The editor is showing something the controller no longer agrees with.
      // Say so once per stale model instead of swallowing every keystroke.
      reportStaleEdit(entryPath, `Reopen ${entryPath} to edit it — the preview shown is no longer current.`);
      return;
    }
    const generation = beginStagingOperation(editStageGenerationRef);
    const key = viewStagingKey(entryPath);
    const original = context.preview.left?.content ?? "";
    const previousEntry = stagedEntries[key];
    if (sameText(content, original)) {
      if (
        stagedEntries[key]?.kind === "edit" &&
        context.activeViewSource
      ) {
        try {
          await unstageViewWrite(sourceId, entryPath);
          if (!isCurrentStagingOperation(editStageGenerationRef, generation)) return;
          setStagedEntries((current) => {
            const next = { ...current };
            delete next[key];
            return next;
          });
        } catch (error) {
          if (isCurrentStagingOperation(editStageGenerationRef, generation)) {
            onMessage(String(error));
          }
        }
      }
      return;
    }
    try {
      setStagedEntries((current) => ({
        ...current,
        [key]: { side: "left", kind: "edit", content },
      }));
      await stageViewWrite(sourceId, entryPath, content);
      if (!isCurrentStagingOperation(editStageGenerationRef, generation)) return;
      setStaleEdit(null);
      onMessage(`Edited ${entryPath} (unsaved)`);
    } catch (error) {
      if (!isCurrentStagingOperation(editStageGenerationRef, generation)) return;
      onMessage(String(error));
      setStagedEntries((current) => {
        const next = { ...current };
        if (previousEntry) next[key] = previousEntry;
        else delete next[key];
        return next;
      });
      onMessage(String(error));
    }
  }, [getContext, onMessage, refuseWhileSaving, reportStaleEdit, stagedEntries]);

  /** Resolves to false when the text was refused and is not staged. */
  const stageFileSide = useCallback(async (
    side: Side,
    entryPath: string,
    content: string,
    model: EntryPreview,
  ): Promise<boolean> => {
    if (refuseWhileSaving()) return false;
    const context = getContext();
    if (
      model.path !== entryPath ||
      context.mode !== "compare" ||
      context.selected?.path !== entryPath ||
      context.preview[side] !== model
    ) {
      return false;
    }
    const key = fileStagingKey(side, entryPath);
    const generation = beginStagingOperation(editStageGenerationRef);
    if (sameText(content, model.content)) {
      if (stagedEntriesRef.current[key]?.kind !== "edit") return true;
      try {
        await unstageCommand(entryPath, side);
        if (!isCurrentStagingOperation(editStageGenerationRef, generation)) return true;
        setStagedEntries((current) => {
          const next = { ...current };
          delete next[key];
          return next;
        });
        onMessage(`Unstaged ${entryPath}.`);
      } catch (error) {
        if (isCurrentStagingOperation(editStageGenerationRef, generation)) {
          onMessage(String(error));
        }
      }
      return true;
    }
    const previousEntry = stagedEntries[key];
    try {
      setStagedEntries((current) => ({
        ...current,
        [key]: { side, kind: "edit", content },
      }));
      await stageWrite(side, entryPath, content);
      if (!isCurrentStagingOperation(editStageGenerationRef, generation)) return true;
      setStagedEntries((current) => {
        // The backend plan holds one change per entry, so this edit replaced the copy.
        if (current[entryPath]?.side !== side) return current;
        const { [entryPath]: _replaced, ...rest } = current;
        return rest;
      });
      setStaleEdit(null);
      onMessage(`Edited ${entryPath} on ${side} (unsaved)`);
      return true;
    } catch (error) {
      if (!isCurrentStagingOperation(editStageGenerationRef, generation)) return true;
      onMessage(String(error));
      setStagedEntries((current) => {
        const next = { ...current };
        if (previousEntry) next[key] = previousEntry;
        else delete next[key];
        return next;
      });
      return false;
    }
  }, [getContext, onMessage, refuseWhileSaving, stagedEntries]);

  const takeAllTo = useCallback(async (target: Side) => {
    const context = getContext();
    if (!context.isTextMerge || !context.selected || refuseWhileSaving()) return;
    const content = editor.getSideContent(target === "left" ? "right" : "left");
    const before = editor.getSideContent(target);
    const entryPath = context.selected.path;
    const model = context.preview[target];
    if (
      content === undefined ||
      before === undefined ||
      !model ||
      !editor.setSideContent(target, content)
    ) {
      return;
    }
    if (await stageFileSide(target, entryPath, content, model)) return;
    if (getContext().selected?.path === entryPath) editor.setSideContent(target, before);
  }, [editor, getContext, refuseWhileSaving, stageFileSide]);

  const moveHunkTo = useCallback(async (target: Side) => {
    const context = getContext();
    if (!context.isTextMerge || !context.selected || refuseWhileSaving()) return;
    const hunk = editor.currentHunk();
    const left = editor.getSideContent("left");
    const right = editor.getSideContent("right");
    const source: Side = target === "left" ? "right" : "left";
    const entryPath = context.selected.path;
    const targetModel = context.preview[target];
    const sourceModel = context.preview[source];
    if (!hunk || left === undefined || right === undefined || !targetModel || !sourceModel) return;
    const resolvedHunk =
      target === "left"
        ? {
            targetStart: hunk.sourceStart,
            targetEnd: hunk.sourceEnd,
            sourceStart: hunk.targetStart,
            sourceEnd: hunk.targetEnd,
          }
        : hunk;
    if (resolvedHunk.sourceEnd < resolvedHunk.sourceStart) {
      onMessage(
        "Nothing to move: the hunk at the cursor only exists on this side.",
      );
      return;
    }
    const targetContent = target === "left" ? left : right;
    const sourceContent = target === "left" ? right : left;
    const result = moveHunk(targetContent, sourceContent, resolvedHunk);
    // Only standalone files take staged work on both sides. Between archives the
    // backend refuses the second side, so there the hunk is copied, not moved.
    const removeFromSource = context.isFileMerge;
    editor.setSideContent(target, result.target);
    if (removeFromSource) editor.setSideContent(source, result.source);
    if (!(await stageFileSide(target, entryPath, result.target, targetModel))) {
      if (getContext().selected?.path !== entryPath) return;
      editor.setSideContent(target, targetContent);
      if (removeFromSource) editor.setSideContent(source, sourceContent);
      return;
    }
    if (removeFromSource) await stageFileSide(source, entryPath, result.source, sourceModel);
  }, [editor, getContext, onMessage, refuseWhileSaving, stageFileSide]);

  /** Unsaved text of an entry: of one Compare side, or of the View source without a side. */
  const draftOf = useCallback((entryPath: string, side?: Side) => (
    stagedEntriesRef.current[side ? fileStagingKey(side, entryPath) : viewStagingKey(entryPath)]?.content
  ), []);

  const pendingOps = useMemo(
    () =>
      Object.entries(stagedEntries).map(([key, entry]) => ({
        key,
        path: stagingEntryPath(key),
        side: entry.side,
        kind: entry.kind,
      })),
    [stagedEntries],
  );

  return {
    state: {
      stagedTarget,
      stagedEntries,
      signedSavePrompt,
      suppressSignedWarningForFile,
      staleEdit,
      saving,
    },
    setters: {
      setSignedSavePrompt,
      setSuppressSignedWarningForFile,
    },
    actions: {
      copy,
      copyMany,
      save,
      confirmSignedSave,
      clearStaged,
      clearStagedForSide,
      projectTempStaged,
      resetStagedProjection,
      unstage,
      dismissStaleEdit,
      stageEdit,
      stageFileSide,
      takeAllTo,
      moveHunkTo,
      draftOf,
    },
    pendingOps,
  };
}
