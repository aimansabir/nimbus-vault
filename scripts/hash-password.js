// Prints a scrypt hash for LOCAL_AUTH_PASSWORD_HASH.
// Usage:  npm run hash-password            (prompts, input hidden)
//         npm run hash-password -- "pass"  (non-interactive)
"use strict";

const readline = require("readline");
const { hashPassword } = require("../src/auth");

function finish(pw) {
  if (!pw || pw.length < 12) {
    console.error("Use a password of at least 12 characters.");
    process.exit(1);
  }
  console.log("\nAdd this line to .env (or App Service → Environment variables):\n");
  console.log(`LOCAL_AUTH_PASSWORD_HASH=${hashPassword(pw)}\n`);
}

const arg = process.argv[2];
if (arg === "--stdin") {
  // Used by infra/scripts/set-admin-password.ps1: the password arrives on stdin
  // (never on a command line) and ONLY the hash is printed.
  let data = "";
  process.stdin.on("data", (d) => (data += d)).on("end", () => {
    const pw = data.replace(/\r?\n$/, "");
    if (pw.length < 12) { console.error("Use a password of at least 12 characters."); process.exit(1); }
    process.stdout.write(hashPassword(pw));
  });
} else if (arg) {
  finish(arg);
} else {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  // Mute everything after the prompt (a paste redraws prompt + typed text together).
  let muted = false;
  rl._writeToOutput = (s) => { if (!muted) rl.output.write(s); };
  rl.question("Password (hidden): ", (pw) => { rl.close(); process.stdout.write("\n"); finish(pw); });
  muted = true;
}
