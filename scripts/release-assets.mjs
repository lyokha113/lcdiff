#!/usr/bin/env node
// Writes the updater manifests into a folder of built, signed release files and
// fails unless the folder then holds exactly the files a release must have.
import { createHash, createPublicKey, verify } from "node:crypto";
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const base64 = (text) => Buffer.from(text, "base64");

// Tauri stores minisign keys and signatures as base64 of the minisign text.
export function verifySignature(data, signature, pubkey) {
  const key = base64(base64(pubkey).toString().split("\n")[1]);
  const signed = base64(base64(signature).toString().split("\n")[1]);
  if (!key.subarray(2, 10).equals(signed.subarray(2, 10))) return false;
  const publicKey = createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key.subarray(10)]),
    format: "der",
    type: "spki",
  });
  return verify(null, createHash("blake2b512").update(data).digest(), publicKey, signed.subarray(10));
}

export function finalizeAssets(dir, { version, notes, pubkey }) {
  const updaters = {
    "darwin-aarch64": `LCDiff-${version}-aarch64.app.tar.gz`,
    "linux-x86_64": `LCDiff_${version}_ubuntu22.04_amd64.AppImage`,
    "windows-x86_64": `LCDiff-${version}-windows-x64-setup.exe`,
  };
  const signed = [...Object.values(updaters), `LCDiff_${version}_ubuntu24.04_amd64.AppImage`];
  const expected = [
    ...signed.flatMap((name) => [name, `${name}.sig`]),
    ...Object.keys(updaters).map((platform) => `latest-${platform}.json`),
    `LCDiff-${version}-aarch64.dmg`,
    `LCDiff_${version}_ubuntu22.04_amd64.deb`,
    `LCDiff_${version}_ubuntu24.04_amd64.deb`,
    "install-linux.sh",
    "install-macos.sh",
  ].sort();

  for (const name of signed) {
    const signature = readFileSync(join(dir, `${name}.sig`), "utf8");
    // Installed apps trust only this key, so a wrong one would block every update.
    if (!verifySignature(readFileSync(join(dir, name)), signature, pubkey)) {
      throw new Error(`${name}: signature does not match the updater key in tauri.conf.json`);
    }
  }
  for (const [platform, name] of Object.entries(updaters)) {
    writeFileSync(join(dir, `latest-${platform}.json`), JSON.stringify({
      version,
      notes,
      pub_date: new Date().toISOString(),
      platforms: {
        [platform]: {
          signature: readFileSync(join(dir, `${name}.sig`), "utf8").trim(),
          url: `https://github.com/lyokha113/lcdiff/releases/download/v${version}/${name}`,
        },
      },
    }, null, 2));
  }
  for (const name of ["install-linux.sh", "install-macos.sh"]) {
    copyFileSync(new URL(name, import.meta.url), join(dir, name));
  }

  const actual = readdirSync(dir).sort();
  const missing = expected.filter((name) => !actual.includes(name));
  const extra = actual.filter((name) => !expected.includes(name));
  if (missing.length || extra.length) {
    throw new Error(`release files do not match: missing [${missing}], unexpected [${extra}]`);
  }
  return actual;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  const { pubkey } = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")).plugins.updater;
  const notes = readFileSync(`docs/release-notes/v${version}.md`, "utf8");
  console.log(finalizeAssets(process.argv[2], { version, notes, pubkey }).join("\n"));
}
