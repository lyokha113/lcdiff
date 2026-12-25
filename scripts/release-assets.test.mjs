import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { finalizeAssets } from "./release-assets.mjs";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const keyId = Buffer.from("lcdiff!!");
const wrap = (...parts) =>
  Buffer.from(`comment\n${Buffer.concat(parts).toString("base64")}\n`).toString("base64");
const pubkey = wrap(
  Buffer.from("Ed"),
  keyId,
  publicKey.export({ format: "der", type: "spki" }).subarray(-32),
);
const signature = (data) =>
  wrap(Buffer.from("ED"), keyId, sign(null, createHash("blake2b512").update(data).digest(), privateKey));

const signed = [
  "LCDiff-1.2.3-aarch64.app.tar.gz",
  "LCDiff-1.2.3-windows-x64-setup.exe",
  "LCDiff_1.2.3_ubuntu22.04_amd64.AppImage",
  "LCDiff_1.2.3_ubuntu24.04_amd64.AppImage",
];
const unsigned = [
  "LCDiff-1.2.3-aarch64.dmg",
  "LCDiff_1.2.3_ubuntu22.04_amd64.deb",
  "LCDiff_1.2.3_ubuntu24.04_amd64.deb",
];
const options = { version: "1.2.3", notes: "notes", pubkey };

function built(t) {
  const dir = mkdtempSync(join(tmpdir(), "lcdiff-release-"));
  t.after(() => rmSync(dir, { recursive: true }));
  for (const name of [...signed, ...unsigned]) writeFileSync(join(dir, name), name);
  for (const name of signed) writeFileSync(join(dir, `${name}.sig`), signature(name));
  return dir;
}

test("writes a manifest per platform next to the complete asset set", (t) => {
  const dir = built(t);
  assert.equal(finalizeAssets(dir, options).length, 16);
  const manifest = JSON.parse(readFileSync(join(dir, "latest-windows-x86_64.json"), "utf8"));
  assert.equal(manifest.version, "1.2.3");
  assert.deepEqual(manifest.platforms, {
    "windows-x86_64": {
      signature: signature("LCDiff-1.2.3-windows-x64-setup.exe"),
      url: "https://github.com/lyokha113/lcdiff/releases/download/v1.2.3/LCDiff-1.2.3-windows-x64-setup.exe",
    },
  });
});

test("rejects a file changed after it was signed", (t) => {
  const dir = built(t);
  writeFileSync(join(dir, signed[1]), "Authenticode ran after the updater signature");
  assert.throws(() => finalizeAssets(dir, options), /setup\.exe: signature does not match/);
});

test("rejects missing and unexpected files", (t) => {
  const dir = built(t);
  rmSync(join(dir, unsigned[0]));
  writeFileSync(join(dir, "LCDiff-1.2.2-aarch64.dmg"), "old");
  assert.throws(
    () => finalizeAssets(dir, options),
    /missing \[LCDiff-1\.2\.3-aarch64\.dmg\], unexpected \[LCDiff-1\.2\.2-aarch64\.dmg\]/,
  );
});
