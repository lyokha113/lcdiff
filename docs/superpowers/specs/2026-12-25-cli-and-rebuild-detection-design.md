# CLI diff and rebuild detection

Status: approved 2026-12-25.

## Why

Comparing two builds of one server JAR reports 367 changed files when three
lines really changed. A person clicks through each class to find them; an AI
agent has to unzip, decompile, and filter by hand, which costs time and tokens.

## Goals

1. `lcdiff diff <left> <right> [--json]` prints only real changes, with code diffs.
2. `lcdiff <left> <right> [--focus <class>]` opens Compare directly, also when
   LCDiff is already running.
3. Two folders of JARs compare as one: each JAR is changed, rebuilt, added,
   removed, or identical. Names that differ only by version are paired.
4. Classes that differ only in debug data are marked without opening them.

Not in this round: an MCP server; pairing renamed JARs in the desktop tree
(Compare pairs and saves by path, so that would change what a merge writes).

## Approaches

- **A. A command in the existing binary (chosen).** Reuses the bundled JRE,
  sidecar, and packaging. Costs a PATH launcher on macOS and console handling
  on Windows, whose release binary is a GUI-subsystem program.
- **B. A separate console binary.** Natural on Windows terminals, but adds one
  more bundled, signed, and updated file on three platforms.

## Design

**Same code.** The sidecar action `codeHash` returns the SHA-256 of ASM's
Textifier output read with `SKIP_DEBUG`, which drops line numbers, local
variable names, and the source file name, and `SKIP_FRAMES`, because stack map
frames follow from the code but depend on constant pool order. Equal hashes mean "rebuilt". A class
that cannot be read counts as changed.

**Rebuilt JAR.** A nested JAR is rebuilt when nothing differs except rebuilt
classes and build metadata (`META-INF/MANIFEST.MF`, `META-INF/maven/**`,
`META-INF/INDEX.LIST`, signature files). The CLI still lists differing build
metadata, so a manifest change is never hidden.

**Desktop.** After a diff appears, a background job returns the rebuilt paths
and the tree moves them to the existing "meta only" status and filter. A new
comparison cancels the old job.

**CLI report.** Inner classes count with their outer class. When the decompiled
source of a changed class is equal, the diff shows bytecode instead. Counts
cover every level; nested entries are addressed as `lib/a.jar!/pkg/A.class`.
Exit code 0 means the comparison ran, 2 means it failed.

**Pairing.** Unmatched JARs in the same folder pair when their names are equal
after version parts are removed, and only when exactly one candidate exists on
each side. Other candidates are reported as ambiguous and left unpaired.

**Opening from the shell.** Two paths open Compare, one path opens View, as
before. Relative paths resolve against the caller's directory.
