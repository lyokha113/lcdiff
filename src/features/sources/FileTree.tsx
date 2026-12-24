import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode,
} from "react";
import { ChevronDown, ChevronRight, File, FileArchive, Folder, FolderOpen } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { statusPresentation } from "@/lib/status";
import { buildNestedTrees, buildTree, fullPathOf, isArchiveKind, type TreeNode } from "@/lib/tree";
import type { ComparePair, Mode, Side, StagedEntry, StatusFilter } from "@/lib/types";

const ROW_HEIGHT = 26;
const OVERSCAN = 12;
// Short trees render whole; windowing only pays for itself on large archives.
const WINDOW_ABOVE = 200;
const FALLBACK_VIEWPORT = 800;

interface FileTreeProps {
  visiblePairs: ComparePair[];
  selected?: ComparePair;
  stagedEntries: Record<string, StagedEntry>;
  mode: Mode;
  /** One column with a trailing status, for the pane beside an open diff. */
  compact?: boolean;
  /** Applied to entries inside nested archives; `visiblePairs` is already filtered. */
  statusFilter?: StatusFilter;
  /** A name filter is active: matches start expanded without touching `expandedPaths`. */
  filtering?: boolean;
  /** Entries exist but the filters hide all of them. */
  allFiltered?: boolean;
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

type NestedTrees = Map<string, TreeNode[]>;

interface TreeRow {
  path: string;
  basePath: string;
  depth: number;
  open: boolean;
  /** Absent on the placeholder shown while a nested archive loads. */
  node?: TreeNode;
}

function collectExpandablePaths(
  nodes: TreeNode[],
  nestedTrees: NestedTrees,
  basePath = "",
  acc: Set<string> = new Set(),
): Set<string> {
  for (const node of nodes) {
    const path = fullPathOf(basePath, node.path);
    if (node.kind === "folder") {
      acc.add(path);
      collectExpandablePaths(node.children, nestedTrees, basePath, acc);
      continue;
    }
    const children = isArchiveKind(node.pair) ? nestedTrees.get(path) : undefined;
    if (children) {
      acc.add(path);
      collectExpandablePaths(children, nestedTrees, path, acc);
    }
  }
  return acc;
}

function flattenRows(
  nodes: TreeNode[],
  nestedTrees: NestedTrees,
  expanded: Set<string>,
  basePath = "",
  depth = 0,
  acc: TreeRow[] = [],
): TreeRow[] {
  for (const node of nodes) {
    const path = fullPathOf(basePath, node.path);
    const open = expanded.has(path);
    acc.push({ path, basePath, depth, open, node });
    if (!open) continue;
    if (node.kind === "folder") {
      flattenRows(node.children, nestedTrees, expanded, basePath, depth + 1, acc);
    } else if (isArchiveKind(node.pair)) {
      const children = nestedTrees.get(path);
      if (children) flattenRows(children, nestedTrees, expanded, path, depth + 1, acc);
      else acc.push({ path: `${path}!/`, basePath: path, depth: depth + 1, open: false });
    }
  }
  return acc;
}

function copyManyLabel(count: number, to: Side): string {
  return `Copy ${count} ${count === 1 ? "file" : "files"} to ${to}`;
}

export function FileTree(props: FileTreeProps) {
  const {
    visiblePairs,
    selected,
    mode,
    compact = false,
    leftLabel,
    rightLabel,
    nestedPairs,
    statusFilter,
    filtering = false,
    allFiltered = false,
    expandAllVersion = 0,
    collapseAllVersion = 0,
    expandedPaths,
    onExpandedPathsChange,
    onExpandArchive,
  } = props;
  const nestedFilter = mode === "compare" ? statusFilter : undefined;
  const tree = useMemo(() => buildTree(visiblePairs), [visiblePairs]);
  const nestedTrees = useMemo(() => buildNestedTrees(nestedPairs, nestedFilter), [nestedPairs, nestedFilter]);
  const pathsKey = useMemo(() => visiblePairs.map((p) => p.path).join("|"), [visiblePairs]);
  const [localExpanded, setLocalExpanded] = useState<Set<string>>(() => new Set());
  // While filtering, everything is open except what the user closes. Kept apart
  // so clearing the filter restores the expansion they had before.
  const [filterCollapsed, setFilterCollapsed] = useState<Set<string>>(() => new Set());
  const storedExpanded = expandedPaths ?? localExpanded;
  const expanded = useMemo(() => {
    if (!filtering) return storedExpanded;
    const open = collectExpandablePaths(tree, nestedTrees);
    for (const path of filterCollapsed) open.delete(path);
    return open;
  }, [filterCollapsed, filtering, nestedTrees, storedExpanded, tree]);
  const updateExpanded = useCallback((next: Set<string>) => {
    if (expandedPaths === undefined) setLocalExpanded(next);
    onExpandedPathsChange?.(next);
  }, [expandedPaths, onExpandedPathsChange]);
  const lastExpandAllVersion = useRef(expandAllVersion);
  const lastCollapseAllVersion = useRef(collapseAllVersion);
  useEffect(() => {
    if (expandedPaths === undefined) setLocalExpanded(new Set());
  }, [expandedPaths, pathsKey]);
  useEffect(() => {
    if (!filtering) setFilterCollapsed(new Set());
  }, [filtering]);
  useEffect(() => {
    if (expandAllVersion !== lastExpandAllVersion.current) {
      lastExpandAllVersion.current = expandAllVersion;
      if (filtering) setFilterCollapsed(new Set());
      else updateExpanded(collectExpandablePaths(tree, nestedTrees));
    }
  }, [expandAllVersion, filtering, nestedTrees, tree, updateExpanded]);
  useEffect(() => {
    if (collapseAllVersion !== lastCollapseAllVersion.current) {
      lastCollapseAllVersion.current = collapseAllVersion;
      if (filtering) setFilterCollapsed(collectExpandablePaths(tree, nestedTrees));
      else updateExpanded(new Set());
    }
  }, [collapseAllVersion, filtering, nestedTrees, tree, updateExpanded]);

  const toggle = (path: string) => {
    const closing = expanded.has(path);
    const next = new Set(filtering ? filterCollapsed : storedExpanded);
    if (closing === filtering) next.add(path);
    else next.delete(path);
    if (filtering) setFilterCollapsed(next);
    else updateExpanded(next);
  };

  const rows = useMemo(() => flattenRows(tree, nestedTrees, expanded), [tree, nestedTrees, expanded]);

  // Rows the bulk selection may hold: top-level files and archives, in render
  // order. Entries inside an expanded archive (`!/`) belong to that archive's own
  // staging flow and stay out.
  const selectableRows = useMemo(
    () => rows.flatMap((row) => (
      row.node?.kind === "file" && !row.basePath ? [{ path: row.path, pair: row.node.pair }] : []
    )),
    [rows],
  );
  const [selection, setSelection] = useState<Set<string>>(() => new Set());
  const selectionAnchor = useRef<string | undefined>(undefined);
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

  // --- windowing -----------------------------------------------------------
  const scroller = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(FALLBACK_VIEWPORT);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setViewport(element.clientHeight || FALLBACK_VIEWPORT));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const windowed = rows.length > WINDOW_ABOVE;
  // Scrolling is not tracked below the threshold, so catch up when crossing it.
  useLayoutEffect(() => {
    if (windowed && scroller.current) setScrollTop(scroller.current.scrollTop);
  }, [windowed]);
  const visibleCount = Math.ceil(viewport / ROW_HEIGHT) + OVERSCAN * 2;
  const start = windowed
    ? Math.max(0, Math.min(Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN, rows.length - visibleCount))
    : 0;
  const renderedRows = windowed ? rows.slice(start, start + visibleCount) : rows;

  const reveal = useCallback((index: number) => {
    const element = scroller.current;
    if (!element || index < 0) return;
    const headerHeight = list.current?.offsetTop ?? 0;
    const top = index * ROW_HEIGHT;
    // The header is sticky, so it covers the first `headerHeight` pixels.
    if (top < element.scrollTop) element.scrollTop = top;
    else if (top + ROW_HEIGHT + headerHeight > element.scrollTop + element.clientHeight) {
      element.scrollTop = top + ROW_HEIGHT + headerHeight - element.clientHeight;
    }
    setScrollTop(element.scrollTop);
  }, []);

  const selectedPath = selected?.path;
  const selectedIndex = useMemo(
    () => (selectedPath ? rows.findIndex((row) => row.path === selectedPath) : -1),
    [rows, selectedPath],
  );
  const revealedPath = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (selectedIndex < 0 || revealedPath.current === selectedPath) return;
    revealedPath.current = selectedPath;
    reveal(selectedIndex);
  }, [reveal, selectedIndex, selectedPath]);

  // --- keyboard ------------------------------------------------------------
  const [activePath, setActivePath] = useState<string>();
  const pendingFocus = useRef<string | undefined>(undefined);
  // The tree is one tab stop: the active row if it is rendered, else the first.
  const tabStop = renderedRows.some((row) => row.path === activePath) ? activePath : renderedRows[0]?.path;
  useLayoutEffect(() => {
    const path = pendingFocus.current;
    if (path === undefined) return;
    pendingFocus.current = undefined;
    // WebKit clamps the scroll offset while React swaps the rows, so reveal again
    // now that the list has its full height back.
    reveal(rows.findIndex((row) => row.path === path));
    const index = renderedRows.findIndex((row) => row.path === path);
    const row = list.current?.querySelectorAll<HTMLElement>(".tree-row")[index];
    row?.focus({ preventScroll: true });
  });

  function handleScroll() {
    const element = scroller.current;
    if (!windowed || !element) return;
    // The focused row may be about to leave the DOM; keep the keyboard in the tree.
    const focused = document.activeElement;
    if (focused !== element && list.current?.contains(focused)) {
      const box = focused!.getBoundingClientRect();
      const view = element.getBoundingClientRect();
      if (box.bottom < view.top || box.top > view.bottom) element.focus({ preventScroll: true });
    }
    // Whole rows only, so scrolling inside one row does not re-render.
    setScrollTop(Math.floor(element.scrollTop / ROW_HEIGHT) * ROW_HEIGHT);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      setSelection(new Set());
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!(event.target instanceof HTMLElement) || !scroller.current?.contains(event.target)) return;
    // Focus sits on the scroller itself once the focused row is scrolled away.
    const current = event.target.dataset.path ?? activePath;
    const index = rows.findIndex((row) => row.path === current);
    const row = rows[index];
    let target: number;
    const backwards = event.key === "ArrowUp" || event.key === "ArrowLeft" || event.key === "End";
    switch (event.key) {
      case "ArrowDown": target = index + 1; break;
      case "ArrowUp": target = index - 1; break;
      case "Home": target = 0; break;
      case "End": target = rows.length - 1; break;
      case "ArrowRight":
      case "ArrowLeft": {
        if (!row?.node) return;
        event.preventDefault();
        const expandable = row.node.kind === "folder" || isArchiveKind(row.node.pair);
        if (event.key === "ArrowRight") {
          if (!expandable) return;
          if (row.open) {
            target = index + 1;
            break;
          }
          if (row.node.kind === "file" && nestedPairs[row.path] === undefined) onExpandArchive(row.path);
          toggle(row.path);
          return;
        }
        if (expandable && row.open) {
          toggle(row.path);
          return;
        }
        target = index - 1;
        while (target >= 0 && rows[target].depth >= row.depth) target -= 1;
        break;
      }
      default: return;
    }
    event.preventDefault();
    while (rows[target] && !rows[target].node) target += backwards ? -1 : 1;
    const next = rows[target];
    if (!next) return;
    reveal(target);
    pendingFocus.current = next.path;
    setActivePath(next.path);
  }

  const twoPane = mode !== "single" && !compact;
  const classes = ["tree", twoPane && "tree-two-pane", mode === "compare" && "tree-compare"];

  return (
    <div
      ref={scroller}
      className={classes.filter(Boolean).join(" ")}
      style={{ "--tree-row-height": `${ROW_HEIGHT}px` } as CSSProperties}
      tabIndex={-1}
      onScroll={handleScroll}
      onKeyDown={handleKeyDown}
    >
      {twoPane && (
        <div className="tree-header" aria-hidden="true">
          <span className="tree-half tree-half-left">{leftLabel ?? "Left"}</span>
          <span className="tree-mid" />
          <span className="tree-half tree-half-right">{rightLabel ?? "Right"}</span>
        </div>
      )}
      {tree.length === 0 && (allFiltered ? (
        <div className="tree-empty" role="status">
          <strong>No files match the filters</strong>
          <p>Change the name or turn on another status above.</p>
        </div>
      ) : (
        <div className="tree-empty" role="status">
          <span className="tree-empty__icon"><FileArchive aria-hidden="true" /></span>
          <strong>{twoPane ? "Nothing to compare yet" : "No source entries yet"}</strong>
          <p>
            {twoPane
              ? "Choose a JAR, ZIP, folder, or text file above on each side, or adjust the Files filter."
              : "Choose a JAR, ZIP, folder, or text file above to start browsing."}
          </p>
        </div>
      ))}
      <div
        ref={list}
        className="tree-rows"
        style={windowed ? {
          paddingTop: start * ROW_HEIGHT,
          paddingBottom: (rows.length - start - renderedRows.length) * ROW_HEIGHT,
        } : undefined}
        onFocus={(event) => {
          const path = (event.target as HTMLElement).dataset.path;
          if (path !== undefined) setActivePath(path);
        }}
        onClick={(event) => {
          // WebKit does not focus a clicked button, and arrow keys start from focus.
          const target = event.target as HTMLElement;
          if (event.currentTarget.contains(target)) {
            target.closest<HTMLElement>(".tree-row")?.focus({ preventScroll: true });
          }
        }}
      >
        {renderedRows.map((row) => row.node ? (
          <FileTreeRow
            {...props}
            key={row.path}
            row={row}
            node={row.node}
            twoPane={twoPane}
            tabIndex={row.path === tabStop ? 0 : -1}
            onToggle={toggle}
            selection={selection}
            bulk={bulk}
            activateRow={activateRow}
          />
        ) : (
          <div key={row.path} className="tree-row" style={{ paddingLeft: `${row.depth * 14 + 8}px` }}>Loading…</div>
        ))}
      </div>
    </div>
  );
}

interface RowProps extends FileTreeProps {
  row: TreeRow;
  node: TreeNode;
  twoPane: boolean;
  tabIndex: number;
  onToggle: (path: string) => void;
  selection: Set<string>;
  bulk: { toLeft: string[]; toRight: string[] };
  activateRow: (path: string, event: MouseEvent) => boolean;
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

const chevronSpacer = <span className="tree-chevron tree-chevron-spacer" aria-hidden="true" />;
const fileChevronSpacer = (
  <span className="tree-chevron tree-chevron-spacer tree-file-chevron-spacer" aria-hidden="true" />
);

function FileTreeRow({ row, node, twoPane, tabIndex, onToggle, ...props }: RowProps) {
  const {
    mode, selected, stagedEntries, nestedPairs, onInspect, onSelect, onCopy, onCopyMany, onUnstage,
    onExpandArchive, selection, bulk, activateRow,
  } = props;
  const { path: fullPath, basePath, depth, open } = row;
  const indent = { paddingLeft: `${depth * 14 + 8}px` };
  const chevron = open ? <ChevronDown className="tree-chevron" /> : <ChevronRight className="tree-chevron" />;

  if (node.kind === "folder") {
    const folderIcon = open ? <FolderOpen className="tree-icon" /> : <Folder className="tree-icon" />;
    return (
      <button
        type="button"
        className="tree-row tree-folder"
        data-path={fullPath}
        tabIndex={tabIndex}
        aria-expanded={open}
        onClick={() => onToggle(fullPath)}
      >
        <span className="tree-half tree-half-left" style={indent}>
          <SideCell present={!twoPane || node.hasLeft} chevron={chevron} icon={folderIcon} name={node.name} />
        </span>
        {mode === "compare" && (
          <span className="tree-mid">
            {node.diffCount > 0 && <span className="folder-rollup">{node.diffCount}</span>}
          </span>
        )}
        {twoPane && (
          <span className="tree-half tree-half-right" style={indent}>
            <SideCell present={node.hasRight} chevron={chevronSpacer} icon={folderIcon} name={node.name} />
          </span>
        )}
      </button>
    );
  }

  const { pair } = node;
  const isArchive = isArchiveKind(pair);
  const fullPair: ComparePair = basePath ? { ...pair, path: fullPath } : pair;
  const pres = statusPresentation(pair.status);
  const canStage = mode === "compare";
  const staged = canStage ? stagedEntries[fullPath] : undefined;
  // While a bulk selection is active it owns the highlight, otherwise the row
  // the app has open stays marked and a two-row selection looks like three.
  const marked = selection.size > 0 ? selection.has(fullPath) : selected?.path === fullPath;
  // A row inside a multi-row selection offers the batch instead of the single
  // copy, so the menu never claims to copy rows the source side does not have.
  const showBulk = onCopyMany && selection.size > 1 && selection.has(fullPath)
    && (bulk.toLeft.length > 0 || bulk.toRight.length > 0);
  const icon = isArchive ? <FileArchive className="tree-icon" /> : <File className="tree-icon" />;

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <button
          type="button"
          className={`tree-row ${isArchive ? "tree-folder" : "tree-file"} ${pair.status} ${marked ? "selected" : ""}`}
          data-path={fullPath}
          tabIndex={tabIndex}
          aria-expanded={isArchive ? open : undefined}
          onClick={(event) => {
            if (!basePath && activateRow(fullPath, event)) return;
            if (!isArchive) {
              onInspect(fullPair);
              return;
            }
            // An archive row owns no diff, so it takes the highlight by
            // becoming the app's selection instead of keeping the old one.
            onSelect(fullPair);
            if (!open && nestedPairs[fullPath] === undefined) onExpandArchive(fullPath);
            onToggle(fullPath);
          }}
          onContextMenu={isArchive ? undefined : () => onSelect(fullPair)}
        >
          <span className="tree-half tree-half-left" style={indent}>
            <SideCell
              present={!twoPane || !!pair.left}
              chevron={isArchive ? chevron : fileChevronSpacer}
              icon={icon}
              name={node.name}
            />
            {staged && (
              <Badge variant={staged.kind === "edit" ? "default" : "secondary"}>
                {staged.kind === "edit" ? "edited" : "copy"} → {staged.side}
              </Badge>
            )}
          </span>
          {mode === "compare" && (
            <span className={`status-chip ${pres.className}`} title={pres.label} aria-label={pres.label}>{pres.glyph}</span>
          )}
          {twoPane && (
            <span className="tree-half tree-half-right" style={indent}>
              <SideCell
                present={!!pair.right}
                chevron={isArchive ? chevronSpacer : fileChevronSpacer}
                icon={icon}
                name={node.name}
              />
            </span>
          )}
        </button>
      </ContextMenuTrigger>
      {canStage && (
        <ContextMenuContent>
          {showBulk ? (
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
          ) : (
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
