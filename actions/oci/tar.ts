// 📼 a minimal reader for an uncompressed (ustar / GNU) tar — enough to read a Docker image archive's
// manifest.json and image config without an npm dependency. Regular files only; long names via the GNU
// `././@LongLink` entry and the ustar prefix field.
import { closeSync, openSync, readSync } from "node:fs";

function str(b: Buffer, off: number, len: number): string {
  const s = b.subarray(off, off + len);
  const nul = s.indexOf(0);
  return s.subarray(0, nul < 0 ? s.length : nul).toString("utf8");
}

function octal(b: Buffer, off: number, len: number): number {
  const s = str(b, off, len).trim();
  return s ? parseInt(s, 8) : 0;
}

/** Reads the named files (exact paths, `./` prefix ignored) out of a tar; returns name → content. */
export function readTarFiles(path: string, want: (name: string) => boolean, maxBytes = 16 * 1024 * 1024): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const fd = openSync(path, "r");
  try {
    const hdr = Buffer.alloc(512);
    let pos = 0;
    let longName = "";
    for (;;) {
      if (readSync(fd, hdr, 0, 512, pos) < 512) break;
      if (hdr.every((x) => x === 0)) break;
      const size = octal(hdr, 124, 12);
      const type = String.fromCharCode(hdr[156] || 48);
      const prefix = str(hdr, 345, 155);
      let name = longName || (prefix ? `${prefix}/${str(hdr, 0, 100)}` : str(hdr, 0, 100));
      longName = "";
      name = name.replace(/^\.\//, "");
      const dataPos = pos + 512;
      if (type === "L") {
        const b = Buffer.alloc(size);
        readSync(fd, b, 0, size, dataPos);
        longName = str(b, 0, size);
      } else if ((type === "0" || type === "\0") && want(name)) {
        if (size > maxBytes) throw new Error(`${name} in ${path} is ${size} bytes, larger than ${maxBytes}`);
        const b = Buffer.alloc(size);
        readSync(fd, b, 0, size, dataPos);
        out.set(name, b);
      }
      pos = dataPos + Math.ceil(size / 512) * 512;
    }
  } finally {
    closeSync(fd);
  }
  return out;
}

/** Writes a tar in memory (tests only need tiny archives): ustar headers, regular files. */
export function makeTar(files: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, "utf8");
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, "utf8");
    h.write("0000644\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148);
    h.write("0", 156);
    h.write("ustar\0", 257);
    h.write("00", 263);
    let sum = 0;
    for (const x of h) sum += x;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    parts.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}
