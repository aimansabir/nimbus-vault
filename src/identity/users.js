// User directory: roles, account status and security restrictions.
//
// Users are stored in the shared state (table "nvusers"), so every application
// instance sees the same roles and the same suspensions.
//
// A user's identity key is STABLE and never a display name or e-mail:
//   local:<username>        local accounts
//   entra:<tenant>:<oid>    Microsoft Entra ID object ID (does not change if the
//                           person's name or e-mail changes)
//   easyauth:<principal-id> App Service Authentication
"use strict";

const { AppError } = require("../errors");
const { mutate, hashKey, encodeKey } = require("../state/store");
const { hashPassword, verifyPassword } = require("./passwords");

const ROLES = ["user", "analyst", "admin"];

// Every permission the backend checks. Roles are additive.
const PERMISSIONS = {
  "files.own": ["user", "admin"], // upload / manage files in your own space
  "files.shared.read": ["user", "analyst", "admin"], // read files uploaded outside the app (Portal)
  "files.shared.write": ["admin"],
  "files.any": ["admin"], // act on other users' files (recovery, investigations)
  "security.read": ["analyst", "admin"], // incidents, scan results, quarantine metadata
  "security.notes": ["analyst", "admin"],
  "security.approve": ["admin"], // approve disruptive response actions, restore access
  "users.manage": ["admin"],
  "audit.read": ["admin", "analyst"],
  "infra.read": ["admin", "analyst"],
  "recovery.manage": ["admin"],
  "settings.manage": ["admin"],
};

const TABLE = "nvusers";
const PK = "u";
const rk = (userKey) => encodeKey(userKey);
const ownerKeyFor = (userKey) => hashKey(`owner:${userKey}`, 16);

function can(user, permission) {
  if (!user || !PERMISSIONS[permission]) return false;
  if (user.status && user.status !== "active") return false; // defence in depth: suspended = no permissions
  return user.roles.some((r) => PERMISSIONS[permission].includes(r));
}

function normalizeRoles(roles) {
  const list = (Array.isArray(roles) ? roles : String(roles || "").split(",")).map((r) => String(r).trim().toLowerCase()).filter(Boolean);
  const bad = list.filter((r) => !ROLES.includes(r));
  if (bad.length) throw new AppError(400, "INVALID_ROLE", `Unknown role(s): ${bad.join(", ")}. Use ${ROLES.join(", ")}.`);
  return [...new Set(list)].sort();
}

// Turns a stored row into the object the rest of the app uses (no password hash!).
function publicUser(row) {
  if (!row) return null;
  return {
    key: row.userKey,
    ownerKey: row.ownerKey,
    provider: row.provider,
    name: row.displayName || row.userKey,
    email: row.email || null,
    roles: String(row.roles || "user").split(",").filter(Boolean),
    status: row.status || "active",
    restrictions: {
      sasBlocked: Boolean(row.sasBlocked),
      writeBlocked: Boolean(row.writeBlocked),
      reason: row.restrictionReason || null,
      incident: row.restrictionIncident || null,
      since: row.restrictedAt || null,
    },
    createdAt: row.createdAt || null,
    lastLoginAt: row.lastLoginAt || null,
  };
}

function createUserDirectory({ store, logger }) {
  const get = async (userKey) => store.get(TABLE, PK, rk(userKey));

  async function find(userKey) {
    return publicUser(await get(userKey));
  }

  async function list() {
    const rows = await store.list(TABLE, PK, { limit: 2000 });
    return rows.map(publicUser).sort((a, b) => a.name.localeCompare(b.name));
  }

  // Creates the user on first sign-in; keeps roles/status for existing users.
  async function ensure(userKey, { provider, displayName, email, roles = ["user"], passwordHash } = {}) {
    const now = new Date().toISOString();
    const row = await mutate(store, TABLE, PK, rk(userKey), (cur) => {
      if (cur.createdAt) {
        // Profile details may change in Entra ID; identity and roles do not.
        if (displayName && cur.displayName !== displayName) cur.displayName = displayName;
        if (email && cur.email !== email) cur.email = email;
        return cur;
      }
      return { ...cur, userKey, ownerKey: ownerKeyFor(userKey), provider, displayName: displayName || userKey, email: email || "", roles: normalizeRoles(roles).join(","), status: "active", passwordHash: passwordHash || "", createdAt: now };
    }, { create: {} });
    return publicUser(row);
  }

  // Local accounts -----------------------------------------------------------
  async function createLocal({ username, password, roles, displayName }) {
    if (!/^[a-z0-9._-]{3,40}$/i.test(String(username || ""))) throw new AppError(400, "INVALID_USERNAME", "Username: 3–40 letters, digits, dots, hyphens or underscores.");
    if (typeof password !== "string" || password.length < 12 || password.length > 200) throw new AppError(400, "WEAK_PASSWORD", "Password must be 12–200 characters.");
    const userKey = `local:${username.toLowerCase()}`;
    if (await get(userKey)) throw new AppError(409, "USER_EXISTS", "A user with that username already exists.");
    return ensure(userKey, { provider: "local", displayName: displayName || username, roles: normalizeRoles(roles || ["user"]), passwordHash: hashPassword(password) });
  }

  // Bootstrap: the configured local admin always exists and is an admin.
  async function ensureLocalAdmin({ username, passwordHash }) {
    const userKey = `local:${username.toLowerCase()}`;
    await mutate(store, TABLE, PK, rk(userKey), (cur) => {
      const roles = new Set(String(cur.roles || "").split(",").filter(Boolean));
      roles.add("admin");
      roles.add("user");
      return { ...cur, userKey, ownerKey: ownerKeyFor(userKey), provider: "local", displayName: cur.displayName || username, email: cur.email || "", status: cur.status || "active", roles: [...roles].sort().join(","), passwordHash, createdAt: cur.createdAt || new Date().toISOString() };
    }, { create: {} });
  }

  // Failed attempts are counted in the SHARED store, so an attacker cannot
  // double their attempts by alternating between the two VMs.
  const LOCK_AFTER = 10;
  const WINDOW_MS = 15 * 60_000;
  async function verifyLocal(username, password) {
    const userKey = `local:${String(username).toLowerCase()}`;
    const found = await get(userKey);
    const row = found?.provider === "local" ? found : null; // only local accounts have passwords
    const hash = row?.passwordHash || DUMMY_HASH;
    const lockedUntil = row?.lockedUntil ? Date.parse(row.lockedUntil) : 0;
    const ok = verifyPassword(password, hash) && Boolean(row?.passwordHash); // always run the slow check (timing)
    if (row && lockedUntil > Date.now()) throw new AppError(429, "TOO_MANY_ATTEMPTS", "Too many failed sign-in attempts. Wait 15 minutes and try again.");
    if (!row) return null;
    if (!ok) {
      await mutate(store, TABLE, PK, rk(userKey), (cur) => {
        const start = cur.failedSince ? Date.parse(cur.failedSince) : 0;
        const fresh = Date.now() - start > WINDOW_MS;
        cur.failedCount = fresh ? 1 : (cur.failedCount || 0) + 1;
        cur.failedSince = fresh ? new Date().toISOString() : cur.failedSince;
        if (cur.failedCount >= LOCK_AFTER) cur.lockedUntil = new Date(Date.now() + WINDOW_MS).toISOString();
        return cur;
      }).catch((err) => logger?.warn("could not record failed login", { code: err.code }));
      return null;
    }
    await mutate(store, TABLE, PK, rk(userKey), (cur) => ({ ...cur, failedCount: 0, failedSince: "", lockedUntil: "", lastLoginAt: new Date().toISOString() })).catch(() => {});
    return publicUser(row);
  }

  async function touchLogin(userKey) {
    await mutate(store, TABLE, PK, rk(userKey), (cur) => ({ ...cur, lastLoginAt: new Date().toISOString() })).catch(() => {});
  }

  // Administration -------------------------------------------------------------
  async function setRoles(userKey, roles, { actor }) {
    const list = normalizeRoles(roles);
    if (!list.length) throw new AppError(400, "INVALID_ROLE", "A user needs at least one role.");
    if (actor?.key === userKey && !list.includes("admin")) throw new AppError(400, "SELF_DEMOTION", "You cannot remove your own admin role.");
    const row = await mutate(store, TABLE, PK, rk(userKey), (cur) => ({ ...cur, roles: list.join(",") }));
    return publicUser(row);
  }

  // status: active | suspended. Restrictions are narrower (SOAR containment).
  async function setStatus(userKey, status, { actor, reason }) {
    if (!["active", "suspended"].includes(status)) throw new AppError(400, "INVALID_STATUS", "Status must be active or suspended.");
    if (actor?.key === userKey && status === "suspended") throw new AppError(400, "SELF_SUSPEND", "You cannot suspend your own account.");
    const row = await mutate(store, TABLE, PK, rk(userKey), (cur) => ({ ...cur, status, statusReason: reason || "", statusChangedAt: new Date().toISOString() }));
    return publicUser(row);
  }

  async function setRestrictions(userKey, { sasBlocked, writeBlocked, reason, incident }) {
    const row = await mutate(store, TABLE, PK, rk(userKey), (cur) => ({
      ...cur,
      sasBlocked: Boolean(sasBlocked),
      writeBlocked: Boolean(writeBlocked),
      restrictionReason: sasBlocked || writeBlocked ? reason || "" : "",
      restrictionIncident: sasBlocked || writeBlocked ? incident || "" : "",
      restrictedAt: sasBlocked || writeBlocked ? new Date().toISOString() : "",
    }));
    return publicUser(row);
  }

  async function resetPassword(userKey, password) {
    if (typeof password !== "string" || password.length < 12) throw new AppError(400, "WEAK_PASSWORD", "Password must be at least 12 characters.");
    await mutate(store, TABLE, PK, rk(userKey), (cur) => {
      if (cur.provider !== "local") throw new AppError(400, "NOT_LOCAL", "Only local accounts have passwords here.");
      return { ...cur, passwordHash: hashPassword(password), failedCount: 0, lockedUntil: "" };
    });
  }

  // Find a user by the short owner key used in blob paths (for display only).
  async function byOwnerKey() {
    const map = new Map();
    for (const u of await list()) map.set(u.ownerKey, u);
    return map;
  }

  return { find, list, ensure, createLocal, ensureLocalAdmin, verifyLocal, touchLogin, setRoles, setStatus, setRestrictions, resetPassword, byOwnerKey };
}

// A real scrypt hash of a random value: used when the username does not exist so
// the response time does not reveal which usernames are valid.
const DUMMY_HASH = hashPassword(require("crypto").randomBytes(16).toString("hex"));

module.exports = { createUserDirectory, publicUser, can, normalizeRoles, ownerKeyFor, ROLES, PERMISSIONS };
