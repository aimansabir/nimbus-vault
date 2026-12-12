// File ownership and access rules.
//
// Blob layout in the files container:
//   users/<owner-key>/<file name>   files uploaded through Nimbus Vault by one user
//   <anything else>                 "shared library": files placed there with the
//                                    Azure Portal or Storage Explorer (Task 4 step 2)
//
// <owner-key> is derived from the user's STABLE identity key (never from a name
// or e-mail), so a user cannot reach another user's files by editing a URL:
//   - your own files: full access (subject to security restrictions)
//   - another user's files: 404 unless you have files.any (administrators)
//   - shared library: everyone can read; only administrators can change it
"use strict";

const { AppError } = require("../errors");
const { can } = require("../identity/users");
const { validateBlobName } = require("../names");

const USER_ROOT = "users/";

const userPrefix = (user) => `${USER_ROOT}${user.ownerKey}/`;
const displayName = (path) => path.split("/").pop();

function classify(path, user) {
  if (path.startsWith(USER_ROOT)) {
    const parts = path.split("/");
    const ownerKey = parts[1] || "";
    return { scope: user && ownerKey === user.ownerKey ? "mine" : "other", ownerKey };
  }
  return { scope: "shared", ownerKey: null };
}

const notFound = () => new AppError(404, "FILE_NOT_FOUND", "File not found.");

// action: read | link | write | create
function authorize(user, rawPath, action) {
  const path = validateBlobName(rawPath);
  const c = classify(path, user);
  if (c.scope === "mine") {
    if (!can(user, "files.own")) throw notFound();
  } else if (c.scope === "other") {
    if (path.split("/").length < 3) throw new AppError(400, "INVALID_NAME", "Invalid file id.");
    if (!can(user, "files.any")) throw notFound(); // never reveal that someone else's file exists
  } else if (action === "read" || action === "link") {
    if (!can(user, "files.shared.read")) throw notFound();
  } else if (!can(user, "files.shared.write")) {
    throw new AppError(403, "READ_ONLY", "Files in the shared library can only be changed by an administrator.");
  }
  if (action === "write" && user.restrictions?.writeBlocked) {
    throw new AppError(403, "RESTRICTED", "Changes to files are temporarily restricted on your account by a security response. Contact an administrator.");
  }
  if (action === "link" && user.restrictions?.sasBlocked) {
    throw new AppError(403, "LINKS_BLOCKED", "New download and sharing links are temporarily disabled on your account by a security response.");
  }
  return { path, ...c };
}

// Which listed files a user may see.
function visibleTo(user, path, { all = false } = {}) {
  const c = classify(path, user);
  if (c.scope === "mine") return can(user, "files.own");
  if (c.scope === "shared") return can(user, "files.shared.read");
  return all && can(user, "files.any");
}

module.exports = { authorize, classify, visibleTo, userPrefix, displayName, USER_ROOT };
