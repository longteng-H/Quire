// Confirms the freshly built exe really carries the icon frames from icon.ico.
//
//   node tools/verify-ico-in-exe.mjs src-tauri/target/release/vellora-tauri.exe
//   node tools/verify-ico-in-exe.mjs <exe> <icon.ico>
//
// icon.ico is read from disk, so this compares the exe against the file that is
// supposed to be embedded — not against a remembered byte pattern.

import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const exeArg = process.argv[2];
if (!exeArg) {
  console.error("usage: node tools/verify-ico-in-exe.mjs <exe> [icon.ico]");
  process.exit(1);
}
const icoPath = resolve(process.argv[3] ?? resolve(here, "../src-tauri/icons/icon.ico"));
const exePath = resolve(exeArg);

const ico = await readFile(icoPath);
const count = ico.readUInt16LE(4);
const frames = [];
for (let i = 0; i < count; i += 1) {
  const entry = 6 + 16 * i;
  const size = ico.readUInt8(entry) === 0 ? 256 : ico.readUInt8(entry);
  const bytes = ico.readUInt32LE(entry + 8);
  const offset = ico.readUInt32LE(entry + 12);
  frames.push({ size, data: ico.subarray(offset, offset + bytes) });
}

const exe = await readFile(exePath);

// A PNG payload starts with a signature, so take the key from the middle of the
// IDAT stream where it is unique to this artwork.
const keyOf = (data) => data.subarray(180, Math.min(244, data.length));

const report = [];
for (const target of [16, 32, 48, 256]) {
  const frame = frames.find((f) => f.size === target);
  if (!frame) {
    report.push({ size: target, found: "missing frame" });
    continue;
  }
  const key = keyOf(frame.data);
  let hits = 0;
  let at = exe.indexOf(key);
  while (at !== -1) {
    hits += 1;
    at = exe.indexOf(key, at + 1);
  }
  report.push({ size: target, hits });
}

console.log(
  JSON.stringify(
    {
      exe: exePath,
      exeBytes: exe.length,
      ico: icoPath,
      icoFrames: frames.map((f) => f.size),
      frameHits: report,
    },
    null,
    2
  )
);
