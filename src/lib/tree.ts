import type { ComparePair, StatusFilter } from "@/lib/types";

export interface TreeFolder {
  kind: "folder";
  name: string;
  path: string;
  children: TreeNode[];
  diffCount: number;
  hasLeft: boolean;
  hasRight: boolean;
}
export interface TreeFile {
  kind: "file";
  name: string;
  path: string;
  pair: ComparePair;
}
export type TreeNode = TreeFolder | TreeFile;

interface MutableFolder extends TreeFolder {
  childMap: Map<string, MutableFolder>;
}

function newFolder(name: string, path: string): MutableFolder {
  return {
    kind: "folder", name, path, children: [], diffCount: 0, hasLeft: false, hasRight: false, childMap: new Map(),
  };
}

export function isDirectoryPair(pair: ComparePair): boolean {
  // Not by name: Java runs a class stored as "p/D.class/", so such an entry must show.
  return [pair.left, pair.right].every((entry) => !entry || entry.kind === "directory");
}

function parentClassLeafName(leafName: string): string | undefined {
  if (!leafName.endsWith(".class")) return undefined;
  const dollarIndex = leafName.indexOf("$");
  if (dollarIndex <= 0) return undefined;
  return `${leafName.slice(0, dollarIndex)}.class`;
}

export function buildTree(pairs: ComparePair[]): TreeNode[] {
  const root = newFolder("", "");
  const fileLists = new Map<MutableFolder, TreeFile[]>();

  for (const pair of pairs) {
    if (isDirectoryPair(pair)) continue;
    const segments = pair.path.split("/").filter(Boolean);
    let folder = root;
    folder.hasLeft ||= Boolean(pair.left);
    folder.hasRight ||= Boolean(pair.right);
    for (let i = 0; i < segments.length - 1; i += 1) {
      const name = segments[i];
      const path = segments.slice(0, i + 1).join("/");
      let next = folder.childMap.get(name);
      if (!next) {
        next = newFolder(name, path);
        folder.childMap.set(name, next);
      }
      folder = next;
      folder.hasLeft ||= Boolean(pair.left);
      folder.hasRight ||= Boolean(pair.right);
    }
    // The slash stays visible, and keeps the entry apart from a real "D.class".
    const leafName = (segments[segments.length - 1] ?? "") + (pair.path.endsWith("/") ? "/" : "");
    const file: TreeFile = { kind: "file", name: leafName, path: pair.path, pair };
    const list = fileLists.get(folder) ?? [];
    list.push(file);
    fileLists.set(folder, list);
    if (pair.status !== "identical") {
      let cursor: MutableFolder | undefined = folder;
      while (cursor) {
        cursor.diffCount += 1;
        cursor = cursor.path === "" ? undefined : ancestorOf(root, cursor.path);
      }
    }
  }

  return finalize(root, fileLists);
}

function ancestorOf(root: MutableFolder, path: string): MutableFolder | undefined {
  const segments = path.split("/").filter(Boolean);
  segments.pop();
  let folder: MutableFolder = root;
  for (const name of segments) {
    const next = folder.childMap.get(name);
    if (!next) return undefined;
    folder = next;
  }
  return folder;
}

function finalize(folder: MutableFolder, fileLists: Map<MutableFolder, TreeFile[]>): TreeNode[] {
  const folders = [...folder.childMap.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((child): TreeFolder => ({
      kind: "folder",
      name: child.name,
      path: child.path,
      diffCount: child.diffCount,
      hasLeft: child.hasLeft,
      hasRight: child.hasRight,
      children: finalize(child, fileLists),
    }));
  const rawFiles = fileLists.get(folder) ?? [];
  const leftParentClassNames = new Set(
    rawFiles
      .filter((file) => file.pair.left && file.name.endsWith(".class") && !parentClassLeafName(file.name))
      .map((file) => file.name),
  );
  const rightParentClassNames = new Set(
    rawFiles
      .filter((file) => file.pair.right && file.name.endsWith(".class") && !parentClassLeafName(file.name))
      .map((file) => file.name),
  );
  const files = rawFiles
    .filter((file) => {
      const parent = parentClassLeafName(file.name);
      if (!parent) return true;
      const leftHasParent = !file.pair.left || leftParentClassNames.has(parent);
      const rightHasParent = !file.pair.right || rightParentClassNames.has(parent);
      return !(leftHasParent && rightHasParent);
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return [...folders, ...files];
}

export function isArchiveKind(pair: ComparePair): boolean {
  return pair.left?.kind === "archive" || pair.right?.kind === "archive";
}

export function fullPathOf(basePath: string, nodePath: string): string {
  return basePath ? `${basePath}!/${nodePath}` : nodePath;
}

/** Trees for every nested archive already loaded, keyed by the archive's full path. */
export function buildNestedTrees(
  nestedPairs: Record<string, ComparePair[]>,
  filter?: StatusFilter,
): Map<string, TreeNode[]> {
  return new Map(Object.entries(nestedPairs).map(([path, children]) => [
    path,
    buildTree(filter ? children.filter((child) => filter.has(child.status)) : children),
  ]));
}

/** Every inspectable file in tree order, including loaded nested archive entries. */
export function orderedFiles(nodes: TreeNode[], nestedTrees: Map<string, TreeNode[]>): ComparePair[] {
  const files: ComparePair[] = [];
  const walk = (level: TreeNode[], basePath: string) => {
    for (const node of level) {
      const path = fullPathOf(basePath, node.path);
      if (node.kind === "folder") walk(node.children, basePath);
      else if (isArchiveKind(node.pair)) walk(nestedTrees.get(path) ?? [], path);
      else files.push(basePath ? { ...node.pair, path } : node.pair);
    }
  };
  walk(nodes, "");
  return files;
}

/** Folder and archive paths that must be open for `path` to be visible. */
export function ancestorPaths(path: string): string[] {
  return [...path.matchAll(/\//g)].map(({ index }) => path.slice(0, index).replace(/!$/, ""));
}

/**
 * The entry a `--focus` argument names: an entry path, `com.x.Foo`, or a bare
 * `Foo` when only one class has that name.
 */
export function findPairForFocus(pairs: ComparePair[], focus: string): ComparePair | undefined {
  const exact = pairs.find((pair) => pair.path === focus);
  if (exact) return exact;
  const classPath = `${focus.replace(/\.class$/, "").replaceAll(".", "/")}.class`;
  const named = pairs.filter(
    (pair) => pair.path === classPath || pair.path.endsWith(`/${classPath}`),
  );
  return named.find((pair) => pair.path === classPath) ?? (named.length === 1 ? named[0] : undefined);
}
