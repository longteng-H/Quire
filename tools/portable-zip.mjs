#!/usr/bin/env node
// Builds the portable Windows zip for Quire.
//
// Usage:
//   node tools/portable-zip.mjs <payloadDir> <outZip> <nameInZip> [version]
//
// Written by hand instead of using Compress-Archive / bsdtar on purpose:
//   - PowerShell 5.1 Compress-Archive stores backslashes as separators, which
//     some third-party unzip tools read as part of the file name.
//   - Windows bsdtar writes forward slashes but encodes non-ASCII names as
//     GBK without the UTF-8 flag, so they arrive garbled.
// This writer keeps ASCII names, forward slashes, and sets bit 11 whenever a
// name does contain non-ASCII characters.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const [, , srcDir, outZip, nameInZip = path.basename(outZip, ".zip")] = process.argv;
if (!srcDir || !outZip) {
  console.error("usage: node portable-zip.mjs <payloadDir> <outZip> [nameInZip]");
  process.exit(1);
}

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function dosTime(date) {
  const time =
    (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day =
    ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

function walk(dir, prefix = "") {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(abs, rel));
    else if (entry.isFile()) out.push({ rel, abs });
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

const files = walk(srcDir);

// Running the app inside the payload directory leaves its runtime state next to
// the exe; shipping that would hand the user someone else's libraries.
const stray = files.filter((f) => f.rel === "settings.json" || f.rel.startsWith("index/"));
if (stray.length) {
  console.error(`refusing to pack runtime state: ${stray.map((f) => f.rel).join(", ")}`);
  console.error("(run the app from an extracted copy, not from the payload directory)");
  process.exit(2);
}

const chunks = [];
const central = [];
let offset = 0;

for (const { rel, abs } of files) {
  const data = fs.readFileSync(abs);
  const name = `${nameInZip}/${rel}`.replace(/\\/g, "/");
  const nameBuf = Buffer.from(name, "utf8");
  const ascii = nameBuf.every((b) => b < 0x80);
  const flags = ascii ? 0 : 0x800;

  // Executables stay stored-ish only if deflate makes them bigger.
  const deflated = zlib.deflateRawSync(data, { level: 9 });
  const payout = deflated.length < data.length ? { method: 8, body: deflated } : { method: 0, body: data };

  const { time, day } = dosTime(fs.statSync(abs).mtime);
  const crc = crc32(data);

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4); // version needed
  local.writeUInt16LE(flags, 6);
  local.writeUInt16LE(payout.method, 8);
  local.writeUInt16LE(time, 10);
  local.writeUInt16LE(day, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(payout.body.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);

  chunks.push(local, nameBuf, payout.body);

  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4); // version made by
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(flags, 8);
  cd.writeUInt16LE(payout.method, 10);
  cd.writeUInt16LE(time, 12);
  cd.writeUInt16LE(day, 14);
  cd.writeUInt32LE(crc, 16);
  cd.writeUInt32LE(payout.body.length, 20);
  cd.writeUInt32LE(data.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(offset, 42);
  central.push(cd, nameBuf);

  offset += local.length + nameBuf.length + payout.body.length;
}

const cdBuf = Buffer.concat(central);
const eocd = Buffer.alloc(22);
eocd.writeUInt32LE(0x06054b50, 0);
eocd.writeUInt16LE(files.length, 8);
eocd.writeUInt16LE(files.length, 10);
eocd.writeUInt32LE(cdBuf.length, 12);
eocd.writeUInt32LE(offset, 16);

fs.mkdirSync(path.dirname(outZip), { recursive: true });
fs.writeFileSync(outZip, Buffer.concat([...chunks, cdBuf, eocd]));

for (const f of files) {
  const n = path.join(srcDir, f.rel);
  console.log(`  ${(fs.statSync(n).size / 1024).toFixed(0).padStart(7)} KB  ${f.rel}`);
}
const total = fs.statSync(outZip).size;
console.log(`zip: ${outZip}  ${total} bytes (${(total / 1048576).toFixed(2)} MB)`);
