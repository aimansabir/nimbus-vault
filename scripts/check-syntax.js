// Runs `node --check` on every JavaScript file of the project (backend, frontend, tests).
"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const root = path.join(__dirname, "..");
const skip = new Set(["node_modules", ".azurite", ".git"]);
const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (p.endsWith(".js")) files.push(p);
  }
})(root);

let failed = 0;
for (const f of files) {
  try {
    execFileSync(process.execPath, ["--check", f], { stdio: "pipe" });
  } catch (err) {
    failed++;
    console.error(`✗ ${path.relative(root, f)}\n${err.stderr}`);
  }
}
console.log(`${files.length - failed}/${files.length} files passed the syntax check.`);
process.exit(failed ? 1 : 0);
