import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { ChevronDown, ChevronRight, File, FileArchive, Folder, FolderOpen } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { statusPresentation } from "@/lib/status";
import { buildTree, isArchiveKind, pairPassesTreeFilter, type TreeNode } from "@/lib/tree";
import type { ComparePair, Mode, Side, StagedEntry, TreeFilter } from "@/lib/types";

interface FileTreeProps {
  visiblePairs: ComparePair[];
  selected?: ComparePair;
  stagedEntries: Record<string, StagedEntry>;
  mode: Mode;
  treeFilter: TreeFilter;
  nestedPairs: Record<string, ComparePair[]>;
  leftLabel?: string;
  rightLabel?: string;
  expandAllVersion?: number;
  collapseAllVersion?: number;
  expandedPaths?: Set<string>;
  onExpandedPathsChange?: (paths: Set<string>) => void;
  onInspect: (pair: ComparePair) => void;
  onSelect: (pair: ComparePair) => void;
  onCopy: (from: Side, to: Side, pair: ComparePair) => void;
  onCopyMany?: (from: Side, to: Side, paths: string[]) => void;
  onUnstage: (entryPath: string) => void;
  onExpandArchive: (fullPath: string) => void;
}

function collectExpandablePaths(
  nodes: TreeNode[],
  nestedPairs: Record<string, ComparePair[]>,
  treeFilter: TreeFilter,
  basePath = "",
  acc: Set<string> = new Set(),
): Set<string> {
  for (const node of nodes) {
    if (node.kind === "folder") {
      acc.add(fullPathOf(basePath, node.path));
      collectExpandablePaths(node.children, nestedPairs, treeFilter, basePath, acc);
      continue;
    }

    if (isArchiveKind(node.pair)) {
      const fullPath = fullPathOf(basePath, node.path);
      const children = nestedPairs[fullPath];
      if (children !== undefined) {
        acc.add(fullPath);
        collectExpandablePaths(
          buildTree(children.filter((child) => pairPassesTreeFilter(child, treeFilter))),
          nestedPairs,
          treeFilter,
          fullPath,
          acc,
        );
      }
    }
  }
  return acc;
}

interface SelectableRow {
  path: string;
  pair: ComparePair;
}

// Rows the bulk selection may hold: top-level files and archives, in render
// order. Entries inside an expanded archive (`!/`) belong to that archive's own
// staging flow and stay out.
function collectSelectableRows(
  nodes: TreeNode[],
  expanded: Set<string>,
  basePath = "",
  acc: SelectableRow[] = [],
): SelectableRow[] {
  for (const node of nodes) {
    if (node.kind === "folder") {
      if (expanded.has(fullPathOf(basePath, node.path))) {
        collectSelectableRows(node.children, expanded, basePath, acc);
      }
      continue;
    }
    acc.push({ path: fullPathOf(basePath, node.path), pair: node.pair });
  }
  return acc;
}

function copyManyLabel(count: number, to: Side): string {
  return `Copy ${count} ${count === 1 ? "file" : "files"} to ${to}`;
}

export function FileTree(props: FileTreeProps) {
  const {
    visiblePairs,
    mode,
    leftLabel,
    rightLabel,
    nestedPairs,
    treeFilter,
    expandAllVersion = 0,
    collapseAllVersion = 0,
    expandedPaths,
    onExpandedPathsChange,
  } = props;
  const effectiveTreeFilter = mode === "compare" ? treeFilter : "all";
  const tree = useMemo(() => buildTree(visiblePairs), [visiblePairs]);
  const pathsKey = useMemo(() => visiblePairs.map((p) => p.path).join("|"), [visiblePairs]);
  const [localExpanded, setLocalExpanded] = useState<Set<string>>(() => new Set());
  const expanded = expandedPaths ?? localExpanded;
  const updateExpanded = useCallback((
    update: Set<string> | ((current: Set<string>) => Set<string>),
  ) => {
    const next = typeof update === "function" ? update(expanded) : update;
    if (expandedPaths === undefined) setLocalExpanded(next);
    onExpandedPathsChange?.(next);
  }, [expanded, expandedPaths, onExpandedPathsChange]);
  const lastExpandAllVersion = useRef(expandAllVersion);
  const lastCollapseAllVersion = useRef(collapseAllVersion);
  useEffect(() => {
    if (expandedPaths === undefined) setLocalExpanded(new Set());
  }, [expandedPaths, pathsKey]);
  useEffect(() => {
    if (expandAllVersion !== lastExpandAllVersion.current) {
      lastExpandAllVersion.current = expandAllVersion;
      updateExpanded(collectExpandablePaths(tree, nestedPairs, effectiveTreeFilter));
    }
  }, [effectiveTreeFilter, expandAllVersion, nestedPairs, tree, updateExpanded]);
  useEffect(() => {
    if (collapseAllVersion !== lastCollapseAllVersion.current) {
      lastCollapseAllVersion.current = collapseAllVersion;
      updateExpanded(new Set());
    }
  }, [collapseAllVersion, updateExpanded]);

  const toggle = (path: string) =>
    updateExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
      });

  const [selection, setSelection] = useState<Set<string>>(() => new Set());
  const selectionAnchor = useRef<string | undefined>(undefined);
  const selectableRows = useMemo(() => collectSelectableRows(tree, expanded), [tree, expanded]);
  const rowOrder = useMemo(() => selectableRows.map((row) => row.path), [selectableRows]);
  const bulk = useMemo(() => {
    const toLeft: string[] = [];
    const toRight: string[] = [];
    for (const row of selectableRows) {
      if (!selection.has(row.path)) continue;
      if (row.pair.right && row.pair.right.kind !== "directory") toLeft.push(row.path);
      if (row.pair.left && row.pair.left.kind !== "directory") toRight.push(row.path);
    }
    return { toLeft, toRight };
  }, [selectableRows, selection]);

  useEffect(() => {
    selectionAnchor.current = undefined;
    setSelection(new Set());
  }, [pathsKey]);

  // Returns true when the click belongs to the selection gesture and the row
  // must not run its own inspect/expand behaviour.
  const activateRow = useCallback((
    path: string,
    event: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
  ) => {
    if (event.ctrlKey || event.metaKey) {
      setSelection((current) => {
        const next = new Set(current);
        if (next.has(path)) next.delete(path);
        else next.add(path);
        return next;
      });
      selectionAnchor.current = path;
      return true;
    }
    if (event.shiftKey && selectionAnchor.current) {
      const anchor = rowOrder.indexOf(selectionAnchor.current);
      const target = rowOrder.indexOf(path);
      if (anchor >= 0 && target >= 0) {
        setSelection(new Set(rowOrder.slice(Math.min(anchor, target), Math.max(anchor, target) + 1)));
        return true;
      }
    }
    selectionAnchor.current = path;
    setSelection(new Set());
    return false;
  }, [rowOrder]);

  const twoPane = mode !== "single";

  return (
    <div
      className={`tree ${twoPane ? "tree-two-pane" : ""}`}
      onKeyDown={(event) => {
        if (event.key === "Escape") setSelection(new Set());
      }}
    >
      {twoPane && (
        <div className="tree-header" aria-hidden="true">
          <span className="tree-half tree-half-left">{leftLabel ?? "Left"}</span>
          <span className="tree-mid" />
          <span className="tree-half tree-half-right">{rightLabel ?? "Right"}</span>
        </div>
      )}
      {tree.length === 0 && (
        <div className="tree-empty" role="status">
          <span className="tree-empty__icon"><FileArchive aria-hidden="true" /></span>
          <strong>{twoPane ? "Nothing to compare yet" : "No source entries yet"}</strong>
          <p>
            {twoPane
              ? "Choose a JAR, ZIP, folder, or text file above on each side, or adjust the Files filter."
              : "Choose a JAR, ZIP, folder, or text file above to start browsing."}
          </p>
        </div>
      )}
      {tree.map((node) => (
        <FileTreeNode
          {...props}
          key={node.path}
          node={node}
          depth={0}
          basePath=""
          expanded={expanded}
          onToggle={toggle}
          treeFilter={effectiveTreeFilter}
          selection={selection}
          bulk={bulk}
          activateRow={activateRow}
        />
      ))}
    </div>
  );
}

interface NodeProps extends FileTreeProps {
  node: TreeNode;
  depth: number;
  basePath: string;
  expanded: Set<string>;
  onToggle: (path: string) => void;
  selection: Set<string>;
  bulk: { toLeft: string[]; toRight: string[] };
  activateRow: (path: string, event: MouseEvent) => boolean;
}

function fullPathOf(basePath: string, nodePath: string): string {
  return basePath ? `${basePath}!/${nodePath}` : nodePath;
}

// One side of a row. Renders the icon + name when the entry exists on that
// side, or a muted gap when it does not.
function SideCell({ present, icon, name, chevron }: {
  present: boolean;
  icon: ReactNode;
  name: string;
  chevron?: ReactNode;
}) {
  if (!present) return <span className="tree-cell tree-gap" aria-hidden="true" />;
  return (
    <span className="tree-cell">
      {chevron}
      {icon}
      <span className="tree-name">{name}</span>
    </span>
  );
}

const fileChevronSpacer = (
  <span className="tree-chevron tree-chevron-spacer tree-file-chevron-spacer" aria-hidden="true" />
);

function BulkCopyItems({ bulk, onCopyMany }: {
  bulk: { toLeft: string[]; toRight: string[] };
  onCopyMany: (from: Side, to: Side, paths: string[]) => void;
}) {
  return (
    <>
      {bulk.toLeft.length > 0 && (
        <ContextMenuItem onSelect={() => onCopyMany("right", "left", bulk.toLeft)}>
          {copyManyLabel(bulk.toLeft.length, "left")}
        </ContextMenuItem>
      )}
      {bulk.toRight.length > 0 && (
        <ContextMenuItem onSelect={() => onCopyMany("left", "right", bulk.toRight)}>
          {copyManyLabel(bulk.toRight.length, "right")}
        </ContextMenuItem>
      )}
    </>
  );
}

function FileTreeNode({ node, depth, basePath, expanded, onToggle, ...props }: NodeProps) {
  const { mode } = props;
  const twoPane = mode !== "single";
  const indent = { paddingLeft: `${depth * 14 + 8}px` };
  const halfIndent = { paddingLeft: `${depth * 14 + 8}px` };

  if (node.kind === "folder") {
    const fullPath = fullPathOf(basePath, node.path);
    const open = expanded.has(fullPath);
    const chevron = open ? <ChevronDown className="tree-chevron" /> : <ChevronRight className="tree-chevron" />;
    const folderIcon = open ? <FolderOpen className="tree-icon" /> : <Folder className="tree-icon" />;
    return (
      <>
        <button
          type="button"
          className="tree-row tree-folder"
          aria-expanded={open}
          onClick={() => onToggle(fullPath)}
        >
          <span className="tree-half tree-half-left" style={halfIndent}>
            <SideCell present={node.hasLeft} chevron={chevron} icon={folderIcon} name={node.name} />
          </span>
          {twoPane && (
            <span className="tree-mid">
              {node.diffCount > 0 && <span className="folder-rollup">● {node.diffCount}</span>}
            </span>
          )}
          {twoPane && (
            <span className="tree-half tree-half-right" style={halfIndent}>
              <SideCell
                present={node.hasRight}
                chevron={<span className="tree-chevron tree-chevron-spacer" aria-hidden="true" />}
                icon={folderIcon}
                name={node.name}
              />
            </span>
          )}
        </button>
        {open && node.children.map((child) => (
          <FileTreeNode {...props} key={child.path} node={child} depth={depth + 1} basePath={basePath} expanded={expanded} onToggle={onToggle} />
        ))}
      </>
    );
  }

  const { pair } = node;
  const fullPath = fullPathOf(basePath, node.path);
  const fullPair: ComparePair = basePath ? { ...pair, path: fullPath } : pair;
  const { selected, stagedEntries, treeFilter, nestedPairs, onInspect, onSelect, onCopy, onCopyMany, onUnstage, onExpandArchive, selection, bulk, activateRow } = props;
  const pres = statusPresentation(pair.status);
  const canStage = mode === "compare";
  const staged = canStage ? stagedEntries[fullPath] : undefined;
  const stagedBadge = staged && (
    <Badge variant={staged.kind === "edit" ? "default" : "secondary"}>
      {staged.kind === "edit" ? "edited" : "copy"} → {staged.side}
    </Badge>
  );
  const statusGlyph = twoPane && (
    <span className="status-chip" title={pres.label} aria-label={pres.label}>{pres.glyph}</span>
  );
  // While a bulk selection is active it owns the highlight, otherwise the row
  // the app has open stays marked and a two-row selection looks like three.
  const marked = selection.size > 0 ? selection.has(fullPath) : selected?.path === fullPath;
  // A row inside a multi-row selection offers the batch instead of the single
  // copy, so the menu never claims to copy rows the source side does not have.
  const bulkItems = onCopyMany && selection.size > 1 && selection.has(fullPath)
    && (bulk.toLeft.length > 0 || bulk.toRight.length > 0)
    ? <BulkCopyItems bulk={bulk} onCopyMany={onCopyMany} />
    : null;

  if (isArchiveKind(pair)) {
    const open = expanded.has(fullPath);
    const children = nestedPairs[fullPath];
    const chevron = open ? <ChevronDown className="tree-chevron" /> : <ChevronRight className="tree-chevron" />;
    return (
      <>
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button
              type="button"
              className={`tree-row tree-folder ${pair.status} ${marked ? "selected" : ""}`}
              aria-expanded={open}
              onClick={(event) => {
                if (!basePath && activateRow(fullPath, event)) return;
                // An archive row owns no diff, so it takes the highlight by
                // becoming the app's selection instead of keeping the old one.
                onSelect(fullPair);
                if (!open && children === undefined) onExpandArchive(fullPath);
                onToggle(fullPath);
              }}
            >
              <span className="tree-half tree-half-left" style={halfIndent}>
                <SideCell
                  present={twoPane ? !!pair.left : true}
                  chevron={chevron}
                  icon={<FileArchive className="tree-icon" />}
                  name={node.name}
                />
                {stagedBadge}
              </span>
              {statusGlyph}
              {twoPane && (
                <span className="tree-half tree-half-right" style={halfIndent}>
                  <SideCell
                    present={!!pair.right}
                    chevron={<span className="tree-chevron tree-chevron-spacer" aria-hidden="true" />}
                    icon={<FileArchive className="tree-icon" />}
                    name={node.name}
                  />
                </span>
              )}
            </button>
          </ContextMenuTrigger>
          {canStage && (
            <ContextMenuContent>
              {bulkItems ?? (
                <>
                  <ContextMenuItem disabled={!pair.right} onSelect={() => onCopy("right", "left", fullPair)}>
                    Copy to left
                  </ContextMenuItem>
                  <ContextMenuItem disabled={!pair.left} onSelect={() => onCopy("left", "right", fullPair)}>
                    Copy to right
                  </ContextMenuItem>
                </>
              )}
              <ContextMenuSeparator />
              <ContextMenuItem disabled={!staged} onSelect={() => onUnstage(fullPath)}>
                Unstage
              </ContextMenuItem>
            </ContextMenuContent>
          )}
        </ContextMenu>
        {open && children === undefined && (
          <div className="tree-row" style={{ paddingLeft: `${(depth + 1) * 14 + 8}px` }}>Loading…</div>
        )}
        {open && children !== undefined && buildTree(children.filter((child) => pairPassesTreeFilter(child, treeFilter))).map((child) => (
          <FileTreeNode {...props} key={child.path} node={child} depth={depth + 1} basePath={fullPath} expanded={expanded} onToggle={onToggle} />
        ))}
      </>
    );
  }

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <button
          type="button"
          style={twoPane ? undefined : indent}
          className={`tree-row tree-file ${pair.status} ${marked ? "selected" : ""}`}
          onClick={(event) => {
            if (!basePath && activateRow(fullPath, event)) return;
            onInspect(fullPair);
          }}
          onContextMenu={() => onSelect(fullPair)}
        >
          <span className="tree-half tree-half-left" style={twoPane ? halfIndent : undefined}>
            <SideCell
              present={twoPane ? !!pair.left : true}
              chevron={fileChevronSpacer}
              icon={<File className="tree-icon" />}
              name={node.name}
            />
            {stagedBadge}
          </span>
          {statusGlyph}
          {twoPane && (
            <span className="tree-half tree-half-right" style={halfIndent}>
              <SideCell
                present={!!pair.right}
                chevron={fileChevronSpacer}
                icon={<File className="tree-icon" />}
                name={node.name}
              />
            </span>
          )}
        </button>
      </ContextMenuTrigger>
      {canStage && (
        <ContextMenuContent>
          {bulkItems ?? (
            <>
              <ContextMenuItem disabled={!pair.right || pair.right.kind === "directory"} onSelect={() => onCopy("right", "left", fullPair)}>
                Copy to left
              </ContextMenuItem>
              <ContextMenuItem disabled={!pair.left || pair.left.kind === "directory"} onSelect={() => onCopy("left", "right", fullPair)}>
                Copy to right
              </ContextMenuItem>
            </>
          )}
          <ContextMenuSeparator />
          <ContextMenuItem disabled={!staged} onSelect={() => onUnstage(fullPath)}>
            Unstage
          </ContextMenuItem>
        </ContextMenuContent>
      )}
    </ContextMenu>
  );
}
