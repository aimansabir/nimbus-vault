// Copies the web app's src/ folder into functions/app-src so the Functions app
// runs exactly the code the test suites cover. Run before publishing:
//   npm run build:functions   (infra/scripts/deploy.ps1 does this for you)
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const target = path.join(root, "functions", "app-src");
fs.rmSync(target, { recursive: true, force: true });
fs.cpSync(path.join(root, "src"), target, { recursive: true });

// Keep the Functions dependencies in step with the web app's.
const app = require(path.join(root, "package.json"));
const fnPath = path.join(root, "functions", "package.json");
const fn = JSON.parse(fs.readFileSync(fnPath, "utf8"));
fn.version = app.version;
fn.dependencies = { "@azure/functions": fn.dependencies["@azure/functions"], ...app.dependencies };
fs.writeFileSync(fnPath, JSON.stringify(fn, null, 2) + "\n");
console.log(`Copied src/ → functions/app-src (${fs.readdirSync(target).length} entries); dependencies synced.`);
