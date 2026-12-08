// Builds the whole icon set from one master SVG.
//
//   node tools/icon-build-from-svg.mjs src-tauri/icons/quire.svg src-tauri/icons
//
// Rasterises with headless Edge (the running app is never used as a renderer),
// packs a 10-frame .ico, and writes the loose PNGs Tauri expects. Every child
// process has a timeout so a broken render fails loudly instead of hanging.
//
// Set EDGE_PATH when Edge lives somewhere other than the default install path.

import { writeFile, readFile, mkdir, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, resolve } from "node:path";
import { tmpdir, platform } from "node:os";

const run = promisify(execFile);

const EDGE =
  process.env.EDGE_PATH ||
  (platform() === "win32" ? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" : "msedge");

const [svgArg, outArg] = process.argv.slice(2);
if (!svgArg || !outArg) {
  console.error("usage: node tools/icon-build-from-svg.mjs <master.svg> <outDir>");
  process.exit(1);
}
const svgPath = resolve(svgArg);
const outDir = resolve(outArg);

const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
const PNG_TARGETS = [
  ["icon.png", 512],
  ["icon-256.png", 256],
  ["32x32.png", 32],
  ["128x128.png", 128],
  ["128x128@2x.png", 256],
];

// --- strip the master down to its inner markup -----------------------------
const raw = await readFile(svgPath, "utf8");
const open = raw.indexOf("<svg");
const openEnd = raw.indexOf(">", open);
const close = raw.lastIndexOf("</svg>");
if (open < 0 || openEnd < 0 || close < 0) throw new Error("master SVG not parseable");
const inner = raw
  .slice(openEnd + 1, close)
  .replace(/<!--[\s\S]*?-->/g, "")
  .replace(/<title>[\s\S]*?<\/title>/g, "")
  .trim();

const pageFor = (size) => `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:transparent;overflow:hidden;width:${size}px;height:${size}px}
svg{display:block}
</style></head><body>
<svg width="${size}" height="${size}" viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">${inner}</svg>
</body></html>`;

const work = resolve(tmpdir(), "quire-icon-build");
await mkdir(work, { recursive: true });
await mkdir(outDir, { recursive: true });

const render = async (size, pngPath) => {
  const page = `${work}/p${size}.html`;
  await writeFile(page, pageFor(size));
  await rm(pngPath, { force: true });
  try {
    await run(
      EDGE,
      [
        "--headless=new",
        "--disable-gpu",
        "--hide-scrollbars",
        "--no-first-run",
        "--no-default-browser-check",
        "--force-device-scale-factor=1",
        `--window-size=${size},${size}`,
        "--default-background-color=00000000",
        `--user-data-dir=${resolve(work, "edge-profile")}`,
        `--screenshot=${pngPath}`,
        `file:///${page.replace(/\\/g, "/")}`,
      ],
      { timeout: 45_000, windowsHide: true }
    );
  } catch (error) {
    if (error.killed) throw new Error(`edge timed out at ${size}px`);
  }
  const buffer = await readFile(pngPath).catch(() => null);
  if (!buffer || buffer.length < 100) throw new Error(`no PNG written for ${size}px`);
  return buffer;
};

// --- .ico ------------------------------------------------------------------
const frames = [];
for (const size of ICO_SIZES) {
  const buffer = await render(size, `${work}/ico-${size}.png`);
  frames.push({ size, buffer });
}

const header = Buffer.alloc(6 + 16 * frames.length);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(frames.length, 4);
let offset = header.length;
const blobs = [];
frames.forEach((frame, index) => {
  const entry = 6 + 16 * index;
  header.writeUInt8(frame.size >= 256 ? 0 : frame.size, entry);
  header.writeUInt8(frame.size >= 256 ? 0 : frame.size, entry + 1);
  header.writeUInt8(0, entry + 2);
  header.writeUInt8(0, entry + 3);
  header.writeUInt16LE(1, entry + 4);
  header.writeUInt16LE(32, entry + 6);
  header.writeUInt32LE(frame.buffer.length, entry + 8);
  header.writeUInt32LE(offset, entry + 12);
  offset += frame.buffer.length;
  blobs.push(frame.buffer);
});
const icoPath = `${outDir}/icon.ico`;
await writeFile(icoPath, Buffer.concat([header, ...blobs]));

// --- loose PNGs ------------------------------------------------------------
const written = [];
for (const [name, size] of PNG_TARGETS) {
  const buffer = await render(size, `${outDir}/${name}`);
  written.push({ name, size, bytes: buffer.length });
}

await rm(work, { recursive: true, force: true }).catch(() => {});
console.log(
  JSON.stringify({
    svg: svgPath,
    ico: { path: icoPath, frames: ICO_SIZES, bytes: offset, dir: dirname(icoPath) },
    png: written,
  })
);
