import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const bundledJava = join(root, "src-tauri", "resources", "jre", "bin", process.platform === "win32" ? "java.exe" : "java");
const java = process.env.LCDIFF_JAVA || (existsSync(bundledJava) ? bundledJava : "java");
const jar = process.env.LCDIFF_SIDECAR_JAR || join(root, "sidecar", "target", "lcdiff-sidecar-0.3.17.jar");
const tmp = mkdtempSync(join(tmpdir(), "lcdiff-sidecar-smoke-"));

try {
  mkdirSync(join(tmp, "demo"));
  mkdirSync(join(tmp, "classes", "demo"), { recursive: true });
  writeFileSync(
    join(tmp, "demo", "Hello.java"),
    [
      "package demo;",
      "public class Hello {",
      '  public String greet() { return "hello-lcdiff"; }',
      '  public Runnable anonymous() { return new Runnable() { public void run() { System.out.println("anon"); } }; }',
      '  public static class Inner { public String value() { return "inner"; } }',
      "}",
      "",
    ].join("\n"),
  );
  // A top-level class whose name merely contains `$`: it must not replace Hello's source.
  writeFileSync(
    join(tmp, "demo", "Hello$Aside.java"),
    'package demo; class Hello$Aside { String value() { return "not-nested"; } }\n',
  );
  writeFileSync(
    join(tmp, "demo", "Lonely.java"),
    'package demo; class Lonely { String value() { return "still-readable"; } }\n',
  );
  writeFileSync(join(tmp, "classes", "Malformed.class"), "not-bytecode");
  writeFileSync(join(tmp, "classes", "demo", "Lonely$Bad.class"), "not-bytecode");
  run("javac", ["--release", "8", "-d", join(tmp, "classes"), join(tmp, "demo", "Hello.java"), join(tmp, "demo", "Hello$Aside.java"), join(tmp, "demo", "Lonely.java")]);
  run("jar", ["cf", join(tmp, "hello.jar"), "-C", join(tmp, "classes"), "."]);

  const child = spawn(java, ["-jar", jar], { stdio: ["pipe", "pipe", "inherit"] });
  let buffered = Buffer.alloc(0);
  const pending = [];
  child.stdout.on("data", (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4) {
      const length = buffered.readUInt32BE(0);
      if (buffered.length < length + 4) return;
      const payload = JSON.parse(buffered.subarray(4, length + 4).toString("utf8"));
      buffered = buffered.subarray(length + 4);
      pending.shift()?.resolve(payload);
    }
  });
  child.on("error", (error) => pending.shift()?.reject(error));
  child.on("exit", (code) => {
    if (code !== 0) pending.shift()?.reject(new Error(`sidecar exited with ${code}`));
  });

  const archive = join(tmp, "hello.jar");
  assertOk(await request(child, pending, { id: "p1", action: "ping" }));
  const cfrDecompiler = await request(child, pending, {
    id: "c1",
    action: "decompile",
    engine: "cfr",
    classpath: [archive],
    entry: "demo/Hello.class",
  });
  assertIncludes(cfrDecompiler, "hello-lcdiff");
  assertIncludes(cfrDecompiler, "Decompiled with CFR");
  assertIncludes(
    await request(child, pending, {
      id: "a1",
      action: "disassemble",
      classpath: [archive],
      entry: "demo/Hello.class",
    }),
    "greet",
  );
  assertIncludes(
    await request(child, pending, {
      id: "inner",
      action: "decompile",
      engine: "cfr",
      classpath: [archive],
      entry: "demo/Hello$Inner.class",
    }),
    "inner",
  );
  assertIncludes(
    await request(child, pending, {
      id: "anonymous",
      action: "decompile",
      engine: "cfr",
      classpath: [archive],
      entry: "demo/Hello$1.class",
    }),
    "anon",
  );
  const defaultDecompiler = await request(child, pending, {
    id: "default-vineflower",
    action: "decompile",
    classpath: [archive],
    entry: "demo/Hello.class",
  });
  assertIncludes(defaultDecompiler, "hello-lcdiff");
  assertNotIncludes(defaultDecompiler, "Decompiled with CFR");
  const vineflowerDecompiler = await request(child, pending, {
    id: "explicit-vineflower",
    action: "decompile",
    engine: "vineflower",
    classpath: [archive],
    entry: "demo/Hello.class",
  });
  assertIncludes(vineflowerDecompiler, "hello-lcdiff");
  assertSameSource(defaultDecompiler, vineflowerDecompiler);
  assertIncludes(vineflowerDecompiler, 'println("anon")');
  assertIncludes(vineflowerDecompiler, 'return "inner"');
  assertNotIncludes(vineflowerDecompiler, "not-nested");
  assertIncludes(
    await request(child, pending, {
      id: "vineflower-inner",
      action: "decompile",
      engine: "vineflower",
      classpath: [archive],
      entry: "demo/Hello$Inner.class",
    }),
    'return "inner"',
  );
  assertIncludes(
    await request(child, pending, {
      id: "vineflower-corrupt-inner",
      action: "decompile",
      engine: "vineflower",
      classpath: [archive],
      entry: "demo/Lonely.class",
    }),
    "still-readable",
  );
  assertIncludes(
    await request(child, pending, {
      id: "jd-core",
      action: "decompile",
      engine: "jdCore",
      classpath: [archive],
      entry: "demo/Hello.class",
    }),
    "hello-lcdiff",
  );
  assertIncludes(
    await request(child, pending, {
      id: "jd-core-v0",
      action: "decompile",
      engine: "jdCoreV0",
      classpath: [archive],
      entry: "demo/Hello.class",
    }),
    "hello-lcdiff",
  );
  // Classes also come from a folder or a class file that was opened on its own.
  const classFolder = join(tmp, "classes");
  const inFolder = { action: "decompile", engine: "vineflower", entry: "demo/Hello.class", classpath: [classFolder] };
  const folderSource = await request(child, pending, { ...inFolder, id: "folder" });
  assertIncludes(folderSource, 'println("anon")');
  assertSameSource(folderSource, vineflowerDecompiler);
  const lonelyFile = join(classFolder, "demo", "Lonely.class");
  assertIncludes(
    await request(child, pending, { ...inFolder, id: "file", entry: "Lonely.class", classpath: [lonelyFile] }),
    "still-readable",
  );
  const outside = await request(child, pending, { id: "outside", action: "codeHash", entry: "../classes/demo/Hello.class", classpath: [join(tmp, "demo")] });
  if (outside.ok) throw new Error("a folder request read a file outside the folder");
  // Names from `-parameters` and unknown attributes are part of the code hash.
  const variants = join(tmp, "variants");
  const hashOf = async (name, source, ...options) => {
    mkdirSync(join(variants, name), { recursive: true });
    writeFileSync(join(variants, "P.java"), source);
    run("javac", ["--release", "8", ...options, "-d", join(variants, name), join(variants, "P.java")]);
    const response = await request(child, pending, { id: name, action: "codeHash", entry: "P.class", classpath: [join(variants, name)] });
    assertOk(response);
    return response.source;
  };
  const gross = await hashOf("gross", "class P { void pay(int gross) {} }", "-parameters");
  const net = await hashOf("net", "class P { void pay(int net) {} }", "-parameters");
  const moved = await hashOf("moved", "\n\nclass P { void pay(int gross) {} }", "-parameters");
  if (gross === net) throw new Error("a renamed runtime parameter was not seen");
  if (gross !== moved) throw new Error("line numbers changed the code hash");
  // A class name that leads out of the output folder must not write there.
  const plain = readFileSync(join(variants, "gross", "P.class"));
  const evilName = "../../evil";
  const at = plain.indexOf(Buffer.from([1, 0, 1, 0x50]));
  const evil = Buffer.concat([plain.subarray(0, at), Buffer.from([1, 0, evilName.length]), Buffer.from(evilName), plain.subarray(at + 4)]);
  writeFileSync(join(variants, "Evil.class"), evil);
  const refused = await request(child, pending, { id: "evil", action: "decompile", engine: "vineflower", entry: "Evil.class", classpath: [variants] });
  if (refused.ok || !refused.message.includes("unsafe class name")) throw new Error(JSON.stringify(refused));

  const malformed = await request(child, pending, {
    id: "malformed",
    action: "disassemble",
    classpath: [archive],
    entry: "Malformed.class",
  });
  if (malformed.ok || malformed.fallback !== "bytecode") throw new Error(JSON.stringify(malformed));
  child.kill();
  console.log(
    "sidecar smoke passed: ping, CFR, inner/anonymous classes, ASM, Vineflower, JD-Core, JD-Core v0, class folders and files, code hash, unsafe names, malformed fallback",
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

function request(child, pending, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  const frame = Buffer.alloc(body.length + 4);
  frame.writeUInt32BE(body.length);
  body.copy(frame, 4);
  return new Promise((resolve, reject) => {
    pending.push({ resolve, reject });
    child.stdin.write(frame);
  });
}

function assertOk(response) {
  if (!response.ok) throw new Error(JSON.stringify(response));
}

function assertIncludes(response, expected) {
  assertOk(response);
  if (!response.source?.includes(expected)) throw new Error(JSON.stringify(response));
}

function assertNotIncludes(response, unexpected) {
  assertOk(response);
  if (response.source?.includes(unexpected)) {
    throw new Error(`unexpected ${JSON.stringify(unexpected)} in ${JSON.stringify(response)}`);
  }
}

function assertSameSource(left, right) {
  assertOk(left);
  assertOk(right);
  if (left.source !== right.source) {
    throw new Error(`source mismatch: ${JSON.stringify({ left, right })}`);
  }
}

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit", env: { ...process.env, PATH: process.env.PATH?.split(delimiter).join(delimiter) } });
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status}`);
}
