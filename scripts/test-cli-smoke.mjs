import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Runs `lcdiff diff` from a built binary against JARs compiled here.
const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
const binary = process.env.LCDIFF_BIN || join(root, "target", "debug", `lcdiff-desktop${exe}`);
const tmp = mkdtempSync(join(tmpdir(), "lcdiff-cli-smoke-"));

const order = (limit) => `package p;
public class Order {
  Runnable expire(int total) {
    return new Runnable() { public void run() { if (${limit} > 1) System.out.println("expire"); } };
  }
}
`;
const same = "package p;\npublic class Same { int twice(int value) { int result = value * 2; return result; } }\n";

try {
  // Same moves down three lines and renames nothing: only its line numbers change.
  jar("old/server-SNAPSHOT.jar", { "p/Order.java": order("total"), "p/Same.java": same }, "one");
  jar("new/server.jar", { "p/Order.java": order("total + 1"), "p/Same.java": `\n\n\n${same}`, "p/Extra.java": "package p; class Extra {}" }, "two");
  jar("old/rebuilt-1.0.jar", { "p/Same.java": same }, "one");
  jar("new/rebuilt-1.0.jar", { "p/Same.java": `\n${same}` }, "two");
  jar("old/gone.jar", { "p/Same.java": same }, "one");
  jar("old/kept.jar", { "p/Same.java": same }, "one");
  copyFileSync(join(tmp, "old/kept.jar"), join(tmp, "new/kept.jar"));
  jar("old/twin-1.jar", { "p/Same.java": same }, "one");
  jar("old/twin-2.jar", { "p/Same.java": same }, "one");
  jar("new/twin-3.jar", { "p/Same.java": same }, "two");

  const pair = diff("old/server-SNAPSHOT.jar", "new/server.jar");
  assert.deepEqual(pair.summary, { changed: 1, rebuilt: 1, added: 1, removed: 0, identical: 0 });
  assert.equal(pair.changed[0].path, "p/Order.class");
  assert.equal(pair.changed[0].view, "java");
  assert.match(pair.changed[0].diff, /^\+.*\+ 1/m);
  assert.deepEqual(pair.added, ["p/Extra.class"]);
  assert.deepEqual(pair.buildMetadata, ["META-INF/MANIFEST.MF"]);
  assert.equal(pair.archives, undefined);

  const folder = diff("old", "new");
  assert.deepEqual(folder.archiveSummary, { changed: 1, rebuilt: 1, added: 1, removed: 3, identical: 1 });
  const status = Object.fromEntries(folder.archives.map((item) => [item.path, item]));
  assert.deepEqual(status["server-SNAPSHOT.jar"], { path: "server-SNAPSHOT.jar", rightPath: "server.jar", status: "changed" });
  assert.equal(status["rebuilt-1.0.jar"].status, "rebuilt");
  assert.equal(status["gone.jar"].status, "removed");
  assert.equal(status["kept.jar"], undefined);
  assert.deepEqual(folder.ambiguousArchives, [{ left: ["twin-1.jar", "twin-2.jar"], right: ["twin-3.jar"] }]);
  assert.deepEqual(folder.changed.map((item) => item.path), ["server-SNAPSHOT.jar!/p/Order.class"]);
  assert.deepEqual(folder.added, ["server.jar!/p/Extra.class"]);

  const text = lcdiff("diff", "old", "new");
  assert.equal(text.status, 0);
  assert.match(text.stdout, /^changed server-SNAPSHOT\.jar -> server\.jar$/m);
  assert.match(text.stdout, /^classes: p\/Order\$1\.class$/m);

  // Two files are one pair even when their names differ.
  writeFileSync(join(tmp, "app-old.properties"), Buffer.from("name=caf\xe9\n", "latin1"));
  writeFileSync(join(tmp, "app new.properties"), Buffer.from("name=caf\xe8\n", "latin1"));
  const files = diff("app-old.properties", "app new.properties");
  assert.deepEqual(files.summary, { changed: 1, rebuilt: 0, added: 0, removed: 0, identical: 0 });
  assert.match(files.changed[0].diff, /^-name=caf\u00e9$/m);

  // Folders of classes, a stored JAR that is no ZIP, and links.
  const params = "package p;\npublic class Params { void pay(int NAME) {} }\n";
  classes("tree-old", { "p/Same.java": same, "p/Params.java": params.replace("NAME", "gross") }, ["-parameters"]);
  classes("tree-new", { "p/Same.java": `\n\n${same}`, "p/Params.java": params.replace("NAME", "net") }, ["-parameters"]);
  writeFileSync(join(tmp, "tree-old", "broken.jar"), "version https://git-lfs one");
  writeFileSync(join(tmp, "tree-new", "broken.jar"), "version https://git-lfs two");
  if (process.platform !== "win32") symlinkSync("p", join(tmp, "tree-old", "link"));
  const tree = diff("tree-old", "tree-new");
  assert.equal(tree.summary.rebuilt, 1);
  assert.deepEqual(tree.changed.map((item) => item.path).sort(), ["broken.jar", "p/Params.class"]);
  assert.match(tree.changed.find((item) => item.path === "broken.jar").error, /not a valid/i);
  if (process.platform !== "win32") assert.deepEqual(tree.skippedLinks, ["link"]);

  // Nothing may stay behind in the temporary folder.
  const clean = join(tmp, "temporary");
  mkdirSync(clean);
  const wrapped = { TMPDIR: clean, TMP: clean, TEMP: clean };
  jar("outer/a.jar", { "p/Same.java": same }, "one", "old/server-SNAPSHOT.jar");
  jar("outer/b.jar", { "p/Same.java": same }, "one", "new/server.jar");
  const outer = spawnSync(binary, ["diff", "outer/a.jar", "outer/b.jar", "--json"], { cwd: tmp, encoding: "utf8", env: { ...process.env, ...wrapped } });
  assert.equal(outer.status, 0, outer.stderr);
  assert.deepEqual(JSON.parse(outer.stdout).changed.map((item) => item.path), ["lib/inner.jar!/p/Order.class"]);
  assert.deepEqual(readdirSync(clean).filter((name) => name.startsWith("lcdiff-")), []);

  const missing = lcdiff("diff", "old/none.jar", "new/server.jar", "--json");
  assert.equal(missing.status, 2);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /none\.jar/);
  assert.equal(lcdiff("diff", "old").status, 2);
  assert.match(lcdiff("--help").stdout, /lcdiff diff <left> <right>/);
  console.log("cli smoke passed: rebuilt classes, inner class diff, folder pairing, ambiguity, single files, class folders, cleanup, errors");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

function jar(path, sources, build, inner) {
  const work = mkdtempSync(join(tmp, "work-"));
  compile(work, join(work, "out"), sources);
  if (inner) {
    mkdirSync(join(work, "out", "lib"));
    copyFileSync(join(tmp, inner), join(work, "out", "lib", "inner.jar"));
  }
  writeFileSync(join(work, "manifest"), `Build: ${build}\n`);
  mkdirSync(dirname(join(tmp, path)), { recursive: true });
  run("jar", ["cfm", join(tmp, path), join(work, "manifest"), "-C", join(work, "out"), "."]);
}

function classes(path, sources, options) {
  compile(mkdtempSync(join(tmp, "work-")), join(tmp, path), sources, options);
}

function compile(work, destination, sources, options = []) {
  const files = Object.entries(sources).map(([name, source]) => {
    const file = join(work, "src", name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
    return file;
  });
  run("javac", ["-g", "--release", "8", "-Xlint:-options", "-d", destination, ...options, ...files]);
}

function diff(left, right) {
  const result = lcdiff("diff", left, right, "--json");
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function lcdiff(...args) {
  const result = spawnSync(binary, args, { cwd: tmp, encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status}`);
}
