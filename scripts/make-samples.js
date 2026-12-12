// Generates small, genuine sample files in ./sample-files for demos and tests:
// a PNG image, a PDF document, a text file, a CSV and a JSON file.
// Run: node scripts/make-samples.js
"use strict";

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const out = path.join(__dirname, "..", "sample-files");
fs.mkdirSync(out, { recursive: true });

// ---- PNG (gradient "cloud" picture, 320×200) ----
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(w, h, pixel) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const [r, g, b] = pixel(x, y);
      const i = y * (w * 4 + 1) + 1 + x * 4;
      raw[i] = r; raw[i + 1] = g; raw[i + 2] = b; raw[i + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const cloud = (x, y) => {
  const inBlob = (cx, cy, r) => (x - cx) ** 2 + (y - cy) ** 2 < r * r;
  if (inBlob(130, 115, 42) || inBlob(180, 95, 55) || inBlob(225, 120, 38) || (y > 115 && y < 155 && x > 110 && x < 245)) return [240, 246, 255];
  const t = x / 320;
  return [Math.round(56 + 136 * t), Math.round(189 - 57 * t), Math.round(248 + 4 * t)];
};
fs.writeFileSync(path.join(out, "cloud-photo.png"), png(320, 200, cloud));

// ---- PDF (one page of text) ----
function pdf(lines) {
  const text = lines.map((l, i) => `BT /F1 ${i === 0 ? 20 : 12} Tf 60 ${740 - i * 26} Td (${l.replace(/[()\\]/g, "\\$&")}) Tj ET`).join("\n");
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(Buffer.byteLength(body)); body += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}
fs.writeFileSync(path.join(out, "project-brief.pdf"), pdf([
  "Nimbus Vault - Sample Document",
  "Task 4: File Storage with Azure Blob Storage",
  "This PDF was uploaded to a PRIVATE Azure Blob container.",
  "It can only be opened through a short-lived, read-only SAS link.",
]));

fs.writeFileSync(path.join(out, "notes.txt"), "Nimbus Vault sample notes\n\n- Container access level: Private\n- Downloads: read-only SAS, 15 minutes\n- Unicode check: café, 日本語, ☁️\n");
fs.writeFileSync(path.join(out, "storage-costs.csv"), "tier,storage_per_gb_month,read_per_10k,minimum_days\nHot,higher,lowest,0\nCool,lower,higher,30\nCold,lower still,higher still,90\n");
fs.writeFileSync(path.join(out, "config-sample.json"), JSON.stringify({ app: "Nimbus Vault", container: "uploads", sasMinutes: 15, publicAccess: false }, null, 2) + "\n");

console.log(`Sample files written to ${out}`);
