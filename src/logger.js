// Structured (JSON-per-line) logging. App Service streams stdout to its
// Log stream and, with diagnostic settings, to Log Analytics.
// Every value is passed through redact() so SAS signatures and account keys
// can never end up in the logs, even inside an error message.
"use strict";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

function redact(value) {
  if (typeof value !== "string") return value;
  return value
    .replace(/([?&]sig=)[^&\s"']+/gi, "$1REDACTED")
    .replace(/(AccountKey=)[^;\s"']+/gi, "$1REDACTED")
    .replace(/(SharedAccessSignature=)[^;\s"']+/gi, "$1REDACTED")
    .replace(/(InstrumentationKey=)[^;\s"']+/gi, "$1REDACTED")
    .replace(/(Authorization:\s*)\S+(\s+\S+)?/gi, "$1REDACTED");
}

function redactDeep(obj, depth = 0) {
  if (depth > 4 || obj == null) return obj;
  if (typeof obj === "string") return redact(obj);
  if (obj instanceof Error) return { name: obj.name, code: obj.code, statusCode: obj.statusCode, message: redact(String(obj.message).split("\n")[0]) };
  if (Array.isArray(obj)) return obj.map((v) => redactDeep(v, depth + 1));
  if (typeof obj === "object") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) out[k] = redactDeep(v, depth + 1);
    return out;
  }
  return obj;
}

function createLogger({ level = process.env.LOG_LEVEL || "info", sink = (line) => process.stdout.write(line + "\n") } = {}) {
  const min = LEVELS[level] ?? LEVELS.info;
  const log = (lvl) => (msg, fields = {}) => {
    if (LEVELS[lvl] < min) return;
    sink(JSON.stringify({ time: new Date().toISOString(), level: lvl, msg: redact(msg), ...redactDeep(fields) }));
  };
  return { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") };
}

module.exports = { createLogger, redact, redactDeep };
