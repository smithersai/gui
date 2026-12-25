/** Just enough PNG to read a Chromium screenshot: 8-bit RGB or RGBA, no interlace. */
import { inflateSync } from "node:zlib";

export type Pixels = { readonly width: number; readonly height: number; at(x: number, y: number): readonly [number, number, number] };

export function readPng(file: Buffer): Pixels {
  if (file.readUInt32BE(0) !== 0x89504e47) throw new TypeError("not a PNG");
  let width = 0;
  let height = 0;
  let size = 0;
  const data: Buffer[] = [];
  for (let at = 8; at < file.length;) {
    const length = file.readUInt32BE(at);
    const type = file.toString("latin1", at + 4, at + 8);
    const body = file.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      size = body[9] === 6 ? 4 : body[9] === 2 ? 3 : 0;
      if (body[8] !== 8 || size === 0 || body[12] !== 0) throw new TypeError("unsupported PNG layout");
    }
    if (type === "IDAT") data.push(body);
    at += length + 12;
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * size;
  const out = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    for (let i = 0; i < stride; i++) {
      const left = i >= size ? out[y * stride + i - size]! : 0;
      const above = y > 0 ? out[(y - 1) * stride + i]! : 0;
      const corner = y > 0 && i >= size ? out[(y - 1) * stride + i - size]! : 0;
      let guess = 0;
      if (filter === 1) guess = left;
      else if (filter === 2) guess = above;
      else if (filter === 3) guess = (left + above) >> 1;
      else if (filter === 4) {
        const p = left + above - corner;
        const [a, b, c] = [Math.abs(p - left), Math.abs(p - above), Math.abs(p - corner)];
        guess = a <= b && a <= c ? left : b <= c ? above : corner;
      }
      out[y * stride + i] = raw[y * (stride + 1) + 1 + i]! + guess;
    }
  }
  return {
    width,
    height,
    at(x, y) {
      if (x < 0 || y < 0 || x >= width || y >= height) throw new RangeError(`no pixel at ${x},${y}`);
      const i = y * stride + x * size;
      return [out[i]!, out[i + 1]!, out[i + 2]!];
    },
  };
}
