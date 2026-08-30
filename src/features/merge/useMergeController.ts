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
}

export interface MergeControllerOptions {
  getContext(): MergeControllerContext;
  editor: WorkspaceMergeEditorPort;
  onMessage(message: string): void;
}

export function useMergeController({
  getContext,
  editor,
  onMessage,
}: MergeControllerOptions) {
  const [stagedTarget, setStagedTarget] = useState<Side>();
  const [stagedEntries, setStagedEntries] = useState<Record<string, StagedEntry>>({});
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

  const copy = useCallback(async (
    from: Side,
    to: Side,
    pair = getContext().selected,
  ) => {
    if (!pair) return;
    try {
      await stageCopy(from, to, pair.path);
      setStagedTarget(to);
      setStagedEntries((current) => ({
        ...current,
        [pair.path]: { side: to, kind: "copy" },
      }));
      onMessage(`Staged ${pair.path}: ${from} -> ${to}`);
    } catch (error) {
      onMessage(String(error));
    }
  }, [getContext, onMessage]);

  // Bulk copy stages every path and merges the staged entries once, so a
  // selection of two hundred files costs one re-render instead of two hundred.
  // A path that fails is reported and skipped: staged entries are per-file, so
  // there is nothing to roll back.
  const copyMany = useCallback(async (from: Side, to: Side, paths: string[]) => {
    if (!paths.length) return;
    const additions: Record<string, StagedEntry> = {};
    let failure = "";
    for (const path of paths) {
      try {
        await stageCopy(from, to, path);
        additions[path] = { side: to, kind: "copy" };
      } catch (error) {
        failure ||= String(error);
      }
    }
    const staged = Object.keys(additions).length;
    if (staged) {
      setStagedTarget(to);
      setStagedEntries((current) => ({ ...current, ...additions }));
    }
    onMessage(staged === paths.length
      ? `Staged ${staged} ${staged === 1 ? "file" : "files"} → ${to}`
      : `Staged ${staged} of ${paths.length} files → ${to}${failure ? `; ${failure}` : ""}`);
  }, [onMessage]);

  const save = useCallback(async (targetSide: Side, signedConfirmed = false) => {
    const context = getContext();
    if (context.mode === "single") {
      if (!context.activeViewSource) return;
      try {
        const result = await commitView(
          context.activeViewSource.id,
          context.backupEnabled,
        );
        setStagedTarget(undefined);
        setStagedEntries({});
        await context.loadViewPairs(context.activeViewSource.id);
        if (context.selected) {
          await context.inspectViewEntry(context.selected, true);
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
        }
        setStagedTarget(undefined);
        setStagedEntries({});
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
      if (
        signed &&
        !signedConfirmed &&
        !signedWarningSuppressions[signedPath]
      ) {
        setSuppressSignedWarningForFile(false);
        setSignedSavePrompt(targetSide);
        return;
      }
      const result = await commitMerge(
        targetSide,
        context.backupEnabled,
        signed,
      );
      setStagedTarget(undefined);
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
      onMessage(String(error));
    }
  }, [getContext, onMessage, signedWarningSuppressions, stagedEntries]);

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
    setStagedTarget(undefined);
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
      setStagedTarget(Object.values(next)[0]?.side);
      onMessage(String(error));
      return false;
    }
    const next = Object.fromEntries(
      Object.entries(stagedEntriesRef.current).filter(([, entry]) => entry.side !== side),
    );
    stagedEntriesRef.current = next;
    setStagedEntries(next);
    setStagedTarget(Object.values(next)[0]?.side);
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
    if (entryPaths.length > 0) setStagedTarget(targetSide);
  }, []);

  const resetStagedProjection = useCallback(() => {
    invalidateStagingOperations(editStageGenerationRef);
    setStagedTarget(undefined);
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
        if (Object.keys(next).length === 0) setStagedTarget(undefined);
        return next;
      });
      onMessage(`Unstaged ${bare}.`);
    } catch (error) {
      onMessage(String(error));
    }
  }, [getContext, onMessage, stagedEntries]);

  const stageEdit = useCallback(async (
    entryPath: string,
    content: string,
    sourceId: string,
    model: EntryPreview,
  ) => {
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
    const previousTarget = stagedTarget;
    if (content === original) {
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
            if (Object.keys(next).length === 0) setStagedTarget(undefined);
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
        [key]: { side: "left", kind: "edit" },
      }));
      setStagedTarget("left");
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
      setStagedTarget((current) => current === "left" ? previousTarget : current);
      onMessage(String(error));
    }
  }, [getContext, onMessage, reportStaleEdit, stagedEntries, stagedTarget]);

  const stageFileSide = useCallback(async (
    side: Side,
    entryPath: string,
    content: string,
    model: EntryPreview,
  ) => {
    const context = getContext();
    if (
      model.path !== entryPath ||
      context.mode !== "compare" ||
      context.selected?.path !== entryPath ||
      context.preview[side] !== model
    ) {
      return;
    }
    const key = fileStagingKey(side, entryPath);
    const original = model.content;
    if (content === original) {
      if (stagedEntries[key]?.kind === "edit") await unstage(key);
      return;
    }
    const generation = beginStagingOperation(editStageGenerationRef);
    const previousEntry = stagedEntries[key];
    const previousTarget = stagedTarget;
    try {
      setStagedEntries((current) => ({
        ...current,
        [key]: { side, kind: "edit" },
      }));
      setStagedTarget(side);
      await stageWrite(side, entryPath, content);
      if (!isCurrentStagingOperation(editStageGenerationRef, generation)) return;
      setStaleEdit(null);
      onMessage(`Edited ${entryPath} on ${side} (unsaved)`);
    } catch (error) {
      if (!isCurrentStagingOperation(editStageGenerationRef, generation)) return;
      onMessage(String(error));
      setStagedEntries((current) => {
        const next = { ...current };
        if (previousEntry) next[key] = previousEntry;
        else delete next[key];
        return next;
      });
      setStagedTarget((current) => current === side ? previousTarget : current);
      onMessage(String(error));
    }
  }, [getContext, onMessage, reportStaleEdit, stagedEntries, stagedTarget, unstage]);

  const takeAllTo = useCallback(async (target: Side) => {
    const context = getContext();
    if (!context.isTextMerge || !context.selected) return;
    const source: Side = target === "left" ? "right" : "left";
    const content = editor.getSideContent(source);
    const model = context.preview[target];
    if (
      content === undefined ||
      !context.selected ||
      !model ||
      !editor.setSideContent(target, content)
    ) {
      return;
    }
    await stageFileSide(target, context.selected.path, content, model);
  }, [editor, getContext, stageFileSide]);

  const moveHunkTo = useCallback((target: Side) => {
    if (!getContext().isTextMerge) return;
    const hunk = editor.currentHunk();
    const left = editor.getSideContent("left");
    const right = editor.getSideContent("right");
    if (!hunk || left === undefined || right === undefined) return;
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
    const source: Side = target === "left" ? "right" : "left";
    editor.setSideContent(target, result.target);
    editor.setSideContent(source, result.source);
    const context = getContext();
    if (!context.selected) return;
    const targetModel = context.preview[target];
    const sourceModel = context.preview[source];
    if (targetModel) {
      void stageFileSide(target, context.selected.path, result.target, targetModel);
    }
    if (sourceModel) {
      void stageFileSide(source, context.selected.path, result.source, sourceModel);
    }
  }, [editor, getContext, onMessage, stageFileSide]);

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
    },
    pendingOps,
  };
}
