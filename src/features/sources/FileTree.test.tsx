import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { FileTree } from "./FileTree";
import type { ComparePair } from "@/lib/types";

const pairs: ComparePair[] = [
  { path: "com/example/App.class", status: "different", left: { path: "com/example/App.class", kind: "class" }, right: { path: "com/example/App.class", kind: "class" } },
  { path: "top.txt", status: "onlyLeft", left: { path: "top.txt", kind: "text" } },
];

function setup(overrides = {}) {
  const props = {
    visiblePairs: pairs, selected: undefined, stagedEntries: {}, mode: "compare" as const,
    nestedPairs: {}, onExpandArchive: vi.fn(),
    onInspect: vi.fn(), onSelect: vi.fn(), onCopy: vi.fn(), onUnstage: vi.fn(),
    ...overrides,
  };
  const utils = render(<FileTree {...props} />);
  return { ...utils, props };
}

describe("FileTree", () => {
  it("renders a composed empty state when no source entries are available", () => {
    setup({ visiblePairs: [] });
    expect(screen.getByText("Nothing to compare yet")).toBeInTheDocument();
    expect(screen.getByText(/Choose a JAR, ZIP, folder, or text file above/)).toBeInTheDocument();
  });

  it("renders folders collapsed by default after a diff loads", () => {
    setup();
    // Paired entries (folders, two-sided files) render once per side in two-pane mode.
    expect(screen.getAllByText("com").length).toBe(2);
    expect(screen.queryByText("App.class")).not.toBeInTheDocument();
    // A left-only file renders only on the left, with a gap on the right.
    expect(screen.getAllByText("top.txt").length).toBe(1);
  });
  it("renders a chevron spacer in file cells so file icons align with folder icons", () => {
    const { container } = setup();

    const fileRows = container.querySelectorAll("button.tree-file");
    expect(fileRows.length).toBeGreaterThan(0);
    for (const row of fileRows) {
      const populatedCells = row.querySelectorAll(".tree-cell:not(.tree-gap)");
      expect(populatedCells.length).toBeGreaterThan(0);
      for (const cell of populatedCells) {
        expect(cell.querySelector(".tree-file-chevron-spacer")).toBeInTheDocument();
      }
    }
  });
  it("clicking a collapsed folder expands it and clicking again hides its files", async () => {
    setup();
    expect(screen.queryByText("App.class")).not.toBeInTheDocument();
    await userEvent.click(screen.getAllByText("com")[0].closest("button")!);
    expect(screen.getAllByText("example").length).toBe(2);
    expect(screen.queryByText("App.class")).not.toBeInTheDocument();
    await userEvent.click(screen.getAllByText("example")[0].closest("button")!);
    expect(screen.getAllByText("App.class").length).toBe(2);
    await userEvent.click(screen.getAllByText("com")[0].closest("button")!);
    expect(screen.queryByText("App.class")).not.toBeInTheDocument();
  });
  it("expands and collapses all visible folders from command props", () => {
    const { rerender, props } = setup({ expandAllVersion: 0, collapseAllVersion: 0 });

    expect(screen.queryByText("App.class")).not.toBeInTheDocument();

    rerender(<FileTree {...props} expandAllVersion={1} collapseAllVersion={0} />);
    expect(screen.getAllByText("App.class").length).toBe(2);

    rerender(<FileTree {...props} expandAllVersion={1} collapseAllVersion={1} />);
    expect(screen.queryByText("App.class")).not.toBeInTheDocument();
  });
  it("clicking a file calls onInspect with its pair", async () => {
    const { props } = setup();
    await userEvent.click(screen.getByText("top.txt"));
    expect(props.onInspect).toHaveBeenCalledWith(pairs[1]);
  });
  it("shows the status glyph for a file", () => {
    setup();
    expect(screen.getByLabelText("left only")).toBeInTheDocument();
    fireEvent.click(screen.getAllByText("com")[0].closest("button")!);
    fireEvent.click(screen.getAllByText("example")[0].closest("button")!);
    expect(screen.getByLabelText("modified")).toBeInTheDocument();
  });
  it("renders a gap on the missing side for one-sided entries", () => {
    const onlyPairs: ComparePair[] = [
      { path: "leftish.txt", status: "onlyLeft", left: { path: "leftish.txt", kind: "text" } },
      { path: "rightish.txt", status: "onlyRight", right: { path: "rightish.txt", kind: "text" } },
    ];
    const { container } = setup({ visiblePairs: onlyPairs });
    expect(screen.getAllByText("leftish.txt").length).toBe(1);
    expect(screen.getAllByText("rightish.txt").length).toBe(1);
    expect(container.querySelectorAll(".tree-gap").length).toBe(2);
  });
  it("renders a one-sided folder name once with a gap on its missing side", () => {
    const { container } = setup({
      visiblePairs: [
        { path: "pkg/left.txt", status: "onlyLeft", left: { path: "pkg/left.txt", kind: "text" } },
      ],
    });

    expect(screen.getAllByText("pkg")).toHaveLength(1);
    expect(container.querySelectorAll(".tree-gap")).toHaveLength(1);
  });
  it("shows a single column with no header in single mode", () => {
    const { container } = setup({ mode: "single" });
    expect(container.querySelector(".tree-header")).toBeNull();
    fireEvent.click(screen.getByText("com").closest("button")!);
    fireEvent.click(screen.getByText("example").closest("button")!);
    expect(screen.getAllByText("App.class").length).toBe(1);
  });

  it("hides copy and unstage context actions in View mode", () => {
    setup({
      mode: "single",
      visiblePairs: [{ path: "App.class", status: "onlyLeft", left: { path: "App.class", kind: "class" } }],
      stagedEntries: { "App.class": { side: "right", kind: "copy" } },
    });

    fireEvent.contextMenu(screen.getByText("App.class").closest("button")!);

    expect(screen.queryByText("Copy to left")).not.toBeInTheDocument();
    expect(screen.queryByText("Copy to right")).not.toBeInTheDocument();
    expect(screen.queryByText("Unstage")).not.toBeInTheDocument();
  });

  it("hides staging badges in View mode", () => {
    setup({
      mode: "single",
      visiblePairs: [{ path: "App.class", status: "onlyLeft", left: { path: "App.class", kind: "class" } }],
      stagedEntries: { "App.class": { side: "right", kind: "copy" } },
    });

    expect(screen.queryByText(/copy/)).not.toBeInTheDocument();
    expect(screen.queryByText(/right/)).not.toBeInTheDocument();
  });
  it("renders a nested archive entry as an expandable row that fetches on click", () => {
    const archivePairs: ComparePair[] = [
      { path: "lib/inner.jar", status: "different", left: { path: "lib/inner.jar", kind: "archive" }, right: { path: "lib/inner.jar", kind: "archive" } },
    ];
    const onExpandArchive = vi.fn();
    render(
      <FileTree
        visiblePairs={archivePairs}
        stagedEntries={{}}
        mode="compare"
        nestedPairs={{}}
        onInspect={() => {}}
        onSelect={() => {}}
        onCopy={() => {}}
        onUnstage={() => {}}
        onExpandArchive={onExpandArchive}
      />,
    );
    fireEvent.click(screen.getAllByText("lib")[0].closest("button")!);
    const row = screen.getAllByText("inner.jar")[0].closest("button")!;
    fireEvent.click(row);
    expect(onExpandArchive).toHaveBeenCalledWith("lib/inner.jar");
  });

  it("applies the tree filter to nested archive children", () => {
    const archivePairs: ComparePair[] = [
      { path: "lib/inner.jar", status: "different", left: { path: "lib/inner.jar", kind: "archive" }, right: { path: "lib/inner.jar", kind: "archive" } },
    ];
    const nestedPairs = {
      "lib/inner.jar": [
        { path: "Changed.class", status: "different" as const, left: { path: "Changed.class", kind: "class" as const }, right: { path: "Changed.class", kind: "class" as const } },
        { path: "Same.class", status: "identical" as const, left: { path: "Same.class", kind: "class" as const }, right: { path: "Same.class", kind: "class" as const } },
      ],
    };
    render(
      <FileTree
        visiblePairs={archivePairs}
        stagedEntries={{}}
        mode="compare"
        statusFilter={new Set(["different"] as const)}
        nestedPairs={nestedPairs}
        onInspect={() => {}}
        onSelect={() => {}}
        onCopy={() => {}}
        onUnstage={() => {}}
        onExpandArchive={() => {}}
      />,
    );
    fireEvent.click(screen.getAllByText("lib")[0].closest("button")!);
    fireEvent.click(screen.getAllByText("inner.jar")[0].closest("button")!);
    expect(screen.getAllByText("Changed.class").length).toBe(2);
    expect(screen.queryByText("Same.class")).not.toBeInTheDocument();
  });

  it("ignores the compare tree filter for nested View children", () => {
    const archivePairs: ComparePair[] = [
      { path: "lib/inner.jar", status: "onlyLeft", left: { path: "lib/inner.jar", kind: "archive" } },
    ];
    const nestedPairs = {
      "lib/inner.jar": [
        { path: "Changed.class", status: "different" as const, left: { path: "Changed.class", kind: "class" as const } },
        { path: "Same.class", status: "identical" as const, left: { path: "Same.class", kind: "class" as const } },
      ],
    };
    render(
      <FileTree
        visiblePairs={archivePairs}
        stagedEntries={{}}
        mode="single"
        statusFilter={new Set(["different"] as const)}
        nestedPairs={nestedPairs}
        onInspect={() => {}}
        onSelect={() => {}}
        onCopy={() => {}}
        onUnstage={() => {}}
        onExpandArchive={() => {}}
      />,
    );
    fireEvent.click(screen.getByText("lib").closest("button")!);
    fireEvent.click(screen.getByText("inner.jar").closest("button")!);
    expect(screen.getByText("Changed.class")).toBeInTheDocument();
    expect(screen.getByText("Same.class")).toBeInTheDocument();
  });
});

describe("FileTree keyboard and windowing", () => {
  const active = () => (document.activeElement as HTMLElement).dataset.path;

  it("moves with the arrow keys and opens and closes folders", () => {
    setup();
    screen.getAllByText("com")[0].closest("button")!.focus();
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });

    press("ArrowRight");
    press("ArrowDown");
    expect(active()).toBe("com/example");
    press("ArrowLeft");
    expect(active()).toBe("com");
    press("ArrowLeft");
    expect(screen.queryByText("example")).not.toBeInTheDocument();
    press("End");
    expect(active()).toBe("top.txt");
    press("Home");
    expect(active()).toBe("com");
  });

  it("is a single tab stop", () => {
    const { container } = setup();
    expect(container.querySelectorAll('.tree-row[tabindex="0"]')).toHaveLength(1);
  });

  it("renders only a window of a large tree and keeps every row reachable", () => {
    const many = Array.from({ length: 5000 }, (_, index): ComparePair => {
      const path = `f${String(index).padStart(4, "0")}.txt`;
      return { path, status: "onlyLeft", left: { path, kind: "text" } };
    });
    const { container } = setup({ visiblePairs: many });
    expect(container.querySelectorAll(".tree-row").length).toBeLessThan(120);
    container.querySelector<HTMLElement>(".tree-row")!.focus();
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(active()).toBe("f4999.txt");
  });

  it("opens folders while filtering and restores the user's expansion afterwards", () => {
    const { rerender, props } = setup({ filtering: true });
    expect(screen.getAllByText("App.class").length).toBe(2);
    fireEvent.click(screen.getAllByText("example")[0].closest("button")!);
    expect(screen.queryByText("App.class")).not.toBeInTheDocument();
    rerender(<FileTree {...props} filtering={false} />);
    expect(screen.queryByText("example")).not.toBeInTheDocument();
  });

  it("explains when the filters hide every file", () => {
    setup({ visiblePairs: [], allFiltered: true });
    expect(screen.getByText("No files match the filters")).toBeInTheDocument();
  });
});

describe("FileTree bulk selection", () => {
  const bulkPairs: ComparePair[] = [
    { path: "a.txt", status: "different", left: { path: "a.txt", kind: "text" }, right: { path: "a.txt", kind: "text" } },
    { path: "b.txt", status: "different", left: { path: "b.txt", kind: "text" }, right: { path: "b.txt", kind: "text" } },
    { path: "only-left.txt", status: "onlyLeft", left: { path: "only-left.txt", kind: "text" } },
  ];

  function setupBulk(overrides = {}) {
    const props = {
      visiblePairs: bulkPairs, selected: undefined, stagedEntries: {}, mode: "compare" as const,
      nestedPairs: {}, onExpandArchive: vi.fn(),
      onInspect: vi.fn(), onSelect: vi.fn(), onCopy: vi.fn(), onUnstage: vi.fn(), onCopyMany: vi.fn(),
      ...overrides,
    };
    return { ...render(<FileTree {...props} />), props };
  }

  // Two-pane rows render the name once per side, so the first match is the row.
  const rowOf = (name: string) => screen.getAllByText(name)[0].closest("button")!;

  it("adds rows to the selection with Ctrl/Cmd-click without inspecting them", () => {
    const { props } = setupBulk();

    fireEvent.click(rowOf("a.txt"), { ctrlKey: true });
    fireEvent.click(rowOf("b.txt"), { metaKey: true });

    expect(props.onInspect).not.toHaveBeenCalled();
    expect(rowOf("a.txt").className).toContain("selected");
    expect(rowOf("b.txt").className).toContain("selected");

    fireEvent.click(rowOf("a.txt"), { ctrlKey: true });
    expect(rowOf("a.txt").className).not.toContain("selected");
    expect(rowOf("b.txt").className).toContain("selected");
  });

  it("replaces the selection on a plain click", () => {
    const { props } = setupBulk();

    fireEvent.click(rowOf("a.txt"), { ctrlKey: true });
    fireEvent.click(rowOf("b.txt"), { ctrlKey: true });
    fireEvent.click(rowOf("a.txt"));

    expect(props.onInspect).toHaveBeenCalledTimes(1);
    expect(rowOf("b.txt").className).not.toContain("selected");
  });

  it("selects the range between the anchor and a Shift-clicked row", () => {
    const { props } = setupBulk();

    fireEvent.click(rowOf("a.txt"));
    fireEvent.click(rowOf("b.txt"), { shiftKey: true });

    expect(props.onInspect).toHaveBeenCalledTimes(1);
    expect(rowOf("b.txt").className).toContain("selected");
  });

  it("offers a bulk copy sized to the rows that have the source side", async () => {
    const { props } = setupBulk();

    fireEvent.click(rowOf("a.txt"), { ctrlKey: true });
    fireEvent.click(rowOf("only-left.txt"), { ctrlKey: true });
    fireEvent.contextMenu(rowOf("a.txt"));

    expect(await screen.findByText("Copy 2 files to right")).toBeInTheDocument();
    expect(screen.getByText("Copy 1 file to left")).toBeInTheDocument();

    await userEvent.click(screen.getByText("Copy 2 files to right"));
    expect(props.onCopyMany).toHaveBeenCalledWith("left", "right", ["a.txt", "only-left.txt"]);
    expect(props.onCopy).not.toHaveBeenCalled();
  });

  it("keeps the single-file menu for a row outside the selection", async () => {
    const { props } = setupBulk();

    fireEvent.click(rowOf("a.txt"), { ctrlKey: true });
    fireEvent.contextMenu(rowOf("b.txt"));

    expect(await screen.findByText("Copy to right")).toBeInTheDocument();
    expect(screen.queryByText(/files to right/)).not.toBeInTheDocument();

    await userEvent.click(screen.getByText("Copy to right"));
    expect(props.onCopy).toHaveBeenCalledWith("left", "right", expect.objectContaining({ path: "b.txt" }));
  });

  it("hands an archive row to the app as the selection on a plain click", () => {
    const jar: ComparePair = {
      path: "app.jar",
      status: "different",
      left: { path: "app.jar", kind: "archive" },
      right: { path: "app.jar", kind: "archive" },
    };
    const { props } = setupBulk({ visiblePairs: [jar], selected: bulkPairs[0] });

    fireEvent.click(rowOf("app.jar"));

    expect(props.onSelect).toHaveBeenCalledWith(expect.objectContaining({ path: "app.jar" }));
  });

  it("hides the single-selection highlight while a bulk selection is active", () => {
    setupBulk({ selected: bulkPairs[0] });

    expect(rowOf("a.txt").className).toContain("selected");

    fireEvent.click(rowOf("b.txt"), { ctrlKey: true });

    expect(rowOf("a.txt").className).not.toContain("selected");
    expect(rowOf("b.txt").className).toContain("selected");
  });

  it("clears the selection on Escape", () => {
    setupBulk();

    fireEvent.click(rowOf("a.txt"), { ctrlKey: true });
    fireEvent.keyDown(rowOf("a.txt"), { key: "Escape" });

    expect(rowOf("a.txt").className).not.toContain("selected");
  });

  it("bulk-selects archive rows but not the entries inside them", () => {
    const nested: ComparePair[] = [
      { path: "app.jar", status: "different", left: { path: "app.jar", kind: "archive" }, right: { path: "app.jar", kind: "archive" } },
      { path: "top.txt", status: "different", left: { path: "top.txt", kind: "text" }, right: { path: "top.txt", kind: "text" } },
    ];
    const { props } = setupBulk({
      visiblePairs: nested,
      nestedPairs: {
        "app.jar": [
          { path: "inside.txt", status: "different", left: { path: "inside.txt", kind: "text" }, right: { path: "inside.txt", kind: "text" } },
        ],
      },
    });

    fireEvent.click(rowOf("app.jar"));
    fireEvent.click(rowOf("inside.txt"), { ctrlKey: true });
    fireEvent.click(rowOf("app.jar"), { ctrlKey: true });
    fireEvent.click(rowOf("top.txt"), { ctrlKey: true });
    fireEvent.contextMenu(rowOf("app.jar"));

    expect(rowOf("inside.txt").className).not.toContain("selected");
    expect(screen.getByText("Copy 2 files to right")).toBeInTheDocument();
  });
});
