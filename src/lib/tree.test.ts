import { describe, expect, it } from "vitest";
import { ancestorPaths, buildNestedTrees, buildTree, findPairForFocus, isArchiveKind, isDirectoryPair, orderedFiles, type TreeFolder, type TreeFile } from "@/lib/tree";
import type { ComparePair } from "@/lib/types";

const pairs: ComparePair[] = [
  { path: "com/example/App.class", status: "different", left: { path: "com/example/App.class", kind: "class" }, right: { path: "com/example/App.class", kind: "class" } },
  { path: "com/example/Meta.class", status: "identical", left: { path: "com/example/Meta.class", kind: "class" }, right: { path: "com/example/Meta.class", kind: "class" } },
  { path: "assets/blob.bin", status: "different", left: { path: "assets/blob.bin", kind: "binary" } },
  { path: "top.txt", status: "onlyLeft", left: { path: "top.txt", kind: "text" } },
];

describe("buildTree", () => {
  it("nests folders and files from path segments", () => {
    const tree = buildTree(pairs);
    expect(tree.map((n) => n.name)).toEqual(["assets", "com", "top.txt"]);
    expect(tree[0].kind).toBe("folder");
    expect(tree[2].kind).toBe("file");
  });

  it("rolls up diffCount per folder (non-identical descendants)", () => {
    const tree = buildTree(pairs);
    const com = tree.find((n) => n.name === "com") as TreeFolder;
    expect(com.kind).toBe("folder");
    expect(com.diffCount).toBe(1);
    const example = com.children.find((n) => n.name === "example") as TreeFolder;
    expect(example.diffCount).toBe(1);
    const assets = tree.find((n) => n.name === "assets") as TreeFolder;
    expect(assets.diffCount).toBe(1);
  });

  it("rolls descendant side presence into folders", () => {
    const [folder] = buildTree([
      { path: "pkg/left.txt", status: "onlyLeft", left: { path: "pkg/left.txt", kind: "text" } },
    ]);
    expect(folder).toMatchObject({ kind: "folder", hasLeft: true, hasRight: false });
  });

  it("places leaf files with their pair and full path", () => {
    const tree = buildTree(pairs);
    const com = tree.find((n) => n.name === "com") as TreeFolder;
    const example = com.children[0] as TreeFolder;
    const app = example.children.find((n) => n.name === "App.class") as TreeFile;
    expect(app.kind).toBe("file");
    expect(app.path).toBe("com/example/App.class");
    expect(app.pair.status).toBe("different");
  });

  it("keeps top-level files at the root", () => {
    const tree = buildTree(pairs);
    const top = tree.find((n) => n.name === "top.txt") as TreeFile;
    expect(top.kind).toBe("file");
    expect(top.path).toBe("top.txt");
  });

  it("does not render a directory entry as a leaf file alongside its folder", () => {
    // backend emits a directory entry (path ends '/') plus a file inside it
    const withDir: ComparePair[] = [
      { path: "Lib/TTLCustomer/", status: "onlyLeft", left: { path: "Lib/TTLCustomer/", kind: "directory" } },
      { path: "Lib/TTLCustomer/ttl.jar", status: "onlyLeft", left: { path: "Lib/TTLCustomer/ttl.jar", kind: "archive" } },
    ];
    const tree = buildTree(withDir);
    const lib = tree.find((n) => n.name === "Lib") as TreeFolder;
    const matches = lib.children.filter((n) => n.name === "TTLCustomer");
    expect(matches).toHaveLength(1);
    expect(matches[0].kind).toBe("folder");
  });

  it("hides nested and anonymous class leaves when the parent class exists in the same folder", () => {
    const withInnerClasses: ComparePair[] = [
      { path: "pkg/MarketSSEventListener.class", status: "identical", left: { path: "pkg/MarketSSEventListener.class", kind: "class" } },
      { path: "pkg/MarketSSEventListener$1.class", status: "identical", left: { path: "pkg/MarketSSEventListener$1.class", kind: "class" } },
      { path: "pkg/MarketSSEventListener$Inner.class", status: "identical", left: { path: "pkg/MarketSSEventListener$Inner.class", kind: "class" } },
      { path: "pkg/OrderBookEventListener.class", status: "identical", left: { path: "pkg/OrderBookEventListener.class", kind: "class" } },
      { path: "pkg/OrderBookEventListener$1.class", status: "identical", left: { path: "pkg/OrderBookEventListener$1.class", kind: "class" } },
    ];

    const tree = buildTree(withInnerClasses);
    const pkg = tree.find((n) => n.name === "pkg") as TreeFolder;

    expect(pkg.children.map((n) => n.name)).toEqual([
      "MarketSSEventListener.class",
      "OrderBookEventListener.class",
    ]);
  });

  it("keeps orphan nested class leaves when the parent class is absent", () => {
    const tree = buildTree([
      { path: "pkg/Outer$Inner.class", status: "identical", left: { path: "pkg/Outer$Inner.class", kind: "class" } },
    ]);
    const pkg = tree.find((n) => n.name === "pkg") as TreeFolder;

    expect(pkg.children.map((n) => n.name)).toEqual(["Outer$Inner.class"]);
  });

  it("keeps a one-sided nested class visible when its parent exists only on the opposite side", () => {
    const tree = buildTree([
      { path: "pkg/Outer.class", status: "onlyLeft", left: { path: "pkg/Outer.class", kind: "class" } },
      { path: "pkg/Outer$Inner.class", status: "onlyRight", right: { path: "pkg/Outer$Inner.class", kind: "class" } },
    ]);
    const pkg = tree.find((n) => n.name === "pkg") as TreeFolder;

    expect(pkg.children.map((n) => n.name)).toEqual(["Outer.class", "Outer$Inner.class"]);
  });

  it("keeps a left-only nested class visible when its parent exists only on the right", () => {
    const tree = buildTree([
      { path: "pkg/Outer.class", status: "onlyRight", right: { path: "pkg/Outer.class", kind: "class" } },
      { path: "pkg/Outer$Inner.class", status: "onlyLeft", left: { path: "pkg/Outer$Inner.class", kind: "class" } },
    ]);
    const pkg = tree.find((n) => n.name === "pkg") as TreeFolder;

    expect(pkg.children.map((n) => n.name)).toEqual(["Outer.class", "Outer$Inner.class"]);
  });

  it("keeps a two-sided nested class visible when its parent exists on only one side", () => {
    const tree = buildTree([
      { path: "pkg/Outer.class", status: "onlyLeft", left: { path: "pkg/Outer.class", kind: "class" } },
      {
        path: "pkg/Outer$Inner.class",
        status: "different",
        left: { path: "pkg/Outer$Inner.class", kind: "class" },
        right: { path: "pkg/Outer$Inner.class", kind: "class" },
      },
    ]);
    const pkg = tree.find((n) => n.name === "pkg") as TreeFolder;

    expect(pkg.children.map((n) => n.name)).toEqual(["Outer.class", "Outer$Inner.class"]);
  });

  it("hides a two-sided nested class when its parent exists on both sides", () => {
    const tree = buildTree([
      {
        path: "pkg/Outer.class",
        status: "identical",
        left: { path: "pkg/Outer.class", kind: "class" },
        right: { path: "pkg/Outer.class", kind: "class" },
      },
      {
        path: "pkg/Outer$Inner.class",
        status: "identical",
        left: { path: "pkg/Outer$Inner.class", kind: "class" },
        right: { path: "pkg/Outer$Inner.class", kind: "class" },
      },
    ]);
    const pkg = tree.find((n) => n.name === "pkg") as TreeFolder;

    expect(pkg.children.map((n) => n.name)).toEqual(["Outer.class"]);
  });

  it("does not hide non-class files that contain a dollar sign", () => {
    const tree = buildTree([
      { path: "assets/foo$bar.txt", status: "identical", left: { path: "assets/foo$bar.txt", kind: "text" } },
      { path: "assets/foo.txt", status: "identical", left: { path: "assets/foo.txt", kind: "text" } },
    ]);
    const assets = tree.find((n) => n.name === "assets") as TreeFolder;

    expect(assets.children.map((n) => n.name)).toEqual(["foo.txt", "foo$bar.txt"]);
  });

  it("only hides nested classes when the parent class is in the same folder", () => {
    const tree = buildTree([
      { path: "a/Outer.class", status: "identical", left: { path: "a/Outer.class", kind: "class" } },
      { path: "b/Outer$Inner.class", status: "identical", left: { path: "b/Outer$Inner.class", kind: "class" } },
    ]);
    const folderB = tree.find((n) => n.name === "b") as TreeFolder;

    expect(folderB.children.map((n) => n.name)).toEqual(["Outer$Inner.class"]);
  });
});

describe("isDirectoryPair", () => {
  it("detects trailing-slash paths and directory-kind entries", () => {
    expect(isDirectoryPair({ path: "a/b/", status: "onlyLeft", left: { path: "a/b/", kind: "directory" } })).toBe(true);
    expect(isDirectoryPair({ path: "a/b", status: "onlyLeft", left: { path: "a/b", kind: "directory" } })).toBe(true);
    expect(isDirectoryPair({ path: "a/b.txt", status: "onlyLeft", left: { path: "a/b.txt", kind: "text" } })).toBe(false);
  });

  it("shows an entry with data whose name ends in a slash as a file", () => {
    const entry = { path: "p/D.class/", kind: "binary" as const };
    const [folder] = buildTree([{ path: entry.path, status: "onlyRight", right: entry }]);
    expect(folder).toMatchObject({ kind: "folder", path: "p", hasRight: true });
    expect((folder as TreeFolder).children).toMatchObject([{ kind: "file", name: "D.class/", path: "p/D.class/" }]);
  });
});

describe("isArchiveKind", () => {
  it("detects archive entries on either side", () => {
    expect(isArchiveKind({ path: "a.jar", status: "different", left: { path: "a.jar", kind: "archive" } })).toBe(true);
    expect(isArchiveKind({ path: "b.jar", status: "onlyRight", right: { path: "b.jar", kind: "archive" } })).toBe(true);
    expect(isArchiveKind({ path: "c.txt", status: "onlyLeft", left: { path: "c.txt", kind: "text" } })).toBe(false);
  });
});

describe("orderedFiles", () => {
  it("walks files in tree order and includes loaded, filtered archive entries", () => {
    const archive: ComparePair = { path: "lib/a.jar", status: "different", left: { path: "lib/a.jar", kind: "archive" } };
    const nested = buildNestedTrees({
      "lib/a.jar": [
        { path: "z.txt", status: "different", left: { path: "z.txt", kind: "text" } },
        { path: "same.txt", status: "identical", left: { path: "same.txt", kind: "text" } },
      ],
    }, new Set(["different"] as const));
    expect(orderedFiles(buildTree([...pairs, archive]), nested).map((pair) => pair.path)).toEqual([
      "assets/blob.bin",
      "com/example/App.class",
      "com/example/Meta.class",
      "lib/a.jar!/z.txt",
      "top.txt",
    ]);
  });
});

describe("ancestorPaths", () => {
  it("lists the folders and archives above an entry", () => {
    expect(ancestorPaths("top.txt")).toEqual([]);
    expect(ancestorPaths("lib/a.jar!/org/x.txt")).toEqual(["lib", "lib/a.jar", "lib/a.jar!/org"]);
  });
});

describe("findPairForFocus", () => {
  const at = (path: string): ComparePair => ({ path, status: "different" });
  const candidates = [at("com/x/Foo.class"), at("com/y/Foo.class"), at("com/x/Bar.class"), at("Baz.class"), at("com/x/Baz.class"), at("conf/app.properties")];
  it.each([
    ["com.x.Foo", "com/x/Foo.class"],
    ["com/x/Foo.class", "com/x/Foo.class"],
    ["Bar", "com/x/Bar.class"],
    ["Baz", "Baz.class"],
    ["conf/app.properties", "conf/app.properties"],
    ["Foo", undefined],
    ["Missing", undefined],
  ])("finds %s", (focus, path) => {
    expect(findPairForFocus(candidates, focus)?.path).toBe(path);
  });
});
