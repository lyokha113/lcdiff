# ReUI workspace revamp

Status: approved 2026-12-24 from a running preview.

## Intent

Restyle the workspace after ReUI and remove friction from the Compare loop: open a
diff, move to the next changed file, repeat. Merge, staging and save behaviour do
not change.

## Decisions

- **Look:** neutral zinc surfaces, one brass accent in both themes, a ReUI `Frame`
  (vendored from the `radix-nova` registry item) around inset panels. Gradients,
  grain and glow are removed.
- **Header:** source pickers and commands share one row.
- **Compare:** the Files tab keeps the two-pane tree. Opening an entry keeps a
  single-column tree beside the diff, with a draggable, keyboard-operable divider.
  Below 720px the diff takes the full width.
- **Tree:** one toolbar filters by name and by each status, with counts. Rows are
  windowed above 200 entries. Arrow keys, Home and End move between rows.
- **Navigation:** previous/next file, and a command palette over the existing
  action registry plus the visible files.
- **Editor:** Monaco themes derived from the app surfaces.
- **Status glyphs:** left is the old side and right is the new side, so an entry
  only on the right is `+` (green) and only on the left is `−` (red). This matches
  the diff editor and reverses the glyphs shipped up to v0.3.16.

## Approaches considered

1. **Replace the old rules in `styles.css` (chosen).** One source per selector.
2. Layer an override stylesheet on top. Fast, but leaves two competing systems.
3. Rebuild on ReUI `tree`, `filters` and `data-grid`. They add dependencies and do
   not cover the two-pane layout, nested archives or the staging menu.

## Non-goals

Diff report export, new preferences, changes to IPC commands or wire types.
