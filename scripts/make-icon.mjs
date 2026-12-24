// Renders build/icon.svg into build/icon.png (256 px) and build/icon.ico (16–256 px) with Electron's Chromium.
// usage: npm run icon        (set ICON_PREVIEW_DIR=<dir> to also write one PNG per size there)
import { app, BrowserWindow } from 'electron';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];

// Runs inside the page: draws the SVG at each size, vector-sharp, keeping transparency.
function render(svg, sizes) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () =>
      resolve(
        sizes.map((size) => {
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = size;
          const ctx = canvas.getContext('2d');
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, 0, 0, size, size);
          return {
            size,
            png: canvas.toDataURL('image/png').split(',')[1],
            rgba: Array.from(ctx.getImageData(0, 0, size, size).data),
          };
        }),
      );
    img.onerror = () => reject(new Error('Không load được build/icon.svg'));
    img.src = `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}`;
  });
}

/** 32-bit BMP (DIB) icon entry: bottom-up BGRA rows plus a 1-bit transparency mask, for older readers. */
function dibEntry(size, rgba) {
  const maskRow = Math.ceil(size / 32) * 4;
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8); // colour + mask
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(size * size * 4 + maskRow * size, 20);
  const pixels = Buffer.alloc(size * size * 4);
  const mask = Buffer.alloc(maskRow * size);
  for (let y = 0; y < size; y++) {
    const src = size - 1 - y;
    for (let x = 0; x < size; x++) {
      const s = (src * size + x) * 4;
      const d = (y * size + x) * 4;
      pixels[d] = rgba[s + 2];
      pixels[d + 1] = rgba[s + 1];
      pixels[d + 2] = rgba[s];
      pixels[d + 3] = rgba[s + 3];
      if (rgba[s + 3] === 0) mask[y * maskRow + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return Buffer.concat([header, pixels, mask]);
}

/** ICO container: BMP entries up to 128 px, PNG for 256 px (the usual Windows layout). */
function buildIco(images) {
  const entries = images.map(({ size, png, rgba }) => ({
    size,
    data: size >= 256 ? Buffer.from(png, 'base64') : dibEntry(size, rgba),
  }));
  const dir = Buffer.alloc(6 + 16 * entries.length);
  dir.writeUInt16LE(1, 2); // type: icon
  dir.writeUInt16LE(entries.length, 4);
  let offset = dir.length;
  entries.forEach(({ size, data }, i) => {
    const at = 6 + 16 * i;
    dir.writeUInt8(size >= 256 ? 0 : size, at); // 0 means 256
    dir.writeUInt8(size >= 256 ? 0 : size, at + 1);
    dir.writeUInt16LE(1, at + 4); // colour planes
    dir.writeUInt16LE(32, at + 6); // bits per pixel
    dir.writeUInt32LE(data.length, at + 8);
    dir.writeUInt32LE(offset, at + 12);
    offset += data.length;
  });
  return Buffer.concat([dir, ...entries.map((e) => e.data)]);
}

app.whenReady().then(async () => {
  try {
    const svg = readFileSync(join(root, 'build/icon.svg'), 'utf8');
    const win = new BrowserWindow({ show: false });
    await win.loadURL('data:text/html,<!doctype html><title>icon</title>');
    const images = await win.webContents.executeJavaScript(`(${render})(${JSON.stringify(svg)}, ${JSON.stringify(SIZES)})`);

    writeFileSync(join(root, 'build/icon.ico'), buildIco(images));
    writeFileSync(join(root, 'build/icon.png'), Buffer.from(images.at(-1).png, 'base64'));
    const preview = process.env.ICON_PREVIEW_DIR;
    if (preview) {
      mkdirSync(preview, { recursive: true });
      for (const { size, png } of images) writeFileSync(join(preview, `icon-${size}.png`), Buffer.from(png, 'base64'));
    }
    console.log(`build/icon.ico (${SIZES.join(', ')} px) và build/icon.png đã được tạo`);
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  }
  app.quit();
});
