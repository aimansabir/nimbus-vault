// Authentication, sessions, CSRF protection and role checks.
//
// Sign-in modes (AUTH_MODE):
//   local    – usernames + scrypt-hashed passwords stored in the shared user table
//   entra    – Microsoft Entra ID (OpenID Connect + PKCE) – used on the VMs
//   easyauth – Azure App Service Authentication headers (App Service only)
//
// Sessions are SERVER-SIDE rows in the shared state store. The browser only
// holds a random session ID in an HttpOnly, SameSite=Strict cookie. Because the
// row lives in Azure Table Storage (STATE_STORE=table), a user who signed in on
// VM 1 is still signed in when the load balancer sends them to VM 2, and a
// logout or suspension on one VM is seen by the other.
//
// CSRF: every POST/PUT/PATCH/DELETE under /api must send X-CSRF-Token. The token
// is a random value stored with the session (so it also survives failover).
"use strict";

const crypto = require("crypto");
const express = require("express");
const { AppError } = require("./errors");
const { hashPassword, verifyPassword } = require("./identity/passwords");
const { publicUser, can } = require("./identity/users");
const { hashKey } = require("./state/store");

// ---------- signed tokens (OIDC state cookie, app share links) ----------
const b64url = (buf) => Buffer.from(buf).toString("base64url");
const hmac = (secret, data) => crypto.createHmac("sha256", secret).update(data).digest();

function signSession(payload, secret) {
  const body = b64url(JSON.stringify(payload));
  return `${body}.${b64url(hmac(secret, body))}`;
}

function verifySession(token, secret, now = Date.now()) {
  if (typeof token !== "string" || token.length > 4096) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = hmac(secret, body);
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!payload.exp || payload.exp < now) return null;
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(header = "") {
  const out = {};
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) {
      const k = part.slice(0, i).trim();
      try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* ignore bad cookie */ }
    }
  }
  return out;
}

function parseEasyAuthPrincipal(req) {
  const id = req.get("x-ms-client-principal-id");
  const name = req.get("x-ms-client-principal-name");
  if (!id || !name) return null;
  let claims = [];
  const raw = req.get("x-ms-client-principal");
  if (raw) {
    try { claims = JSON.parse(Buffer.from(raw, "base64").toString("utf8")).claims || []; } catch { /* ignore */ }
  }
  const claim = (t) => claims.find((c) => c.typ === t)?.val;
  return {
    id,
    name,
    displayName: claim("name") || name,
    email: (claim("preferred_username") || claim("http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress") || name).toLowerCase(),
    provider: req.get("x-ms-client-principal-idp") || "aad",
  };
}

const SESSION_CACHE_MS = 3000; // how long an instance may reuse a session lookup

function createAuth(config, { store, users, activity, logger, entraClient } = {}) {
  const a = config.auth;
  const secret = a.sessionSecret;
  const secure = config.isProduction;
  const COOKIE = secure ? "__Host-nv_sid" : "nv_sid";
  const OIDC_COOKIE = secure ? "__Host-nv_oidc" : "nv_oidc";
  const cookieOpts = (req, maxAge) => ({ httpOnly: true, sameSite: "strict", secure: secure || req.secure, path: "/", ...(maxAge ? { maxAge } : {}) });
  const cache = new Map(); // sid hash -> { at, session, user }

  const audit = (req, evt) => activity?.record({ ip: req.ip, correlationId: req.id, ...evt });

  // ---------- sessions ----------
  async function createSession(req, res, user) {
    const sid = crypto.randomBytes(32).toString("base64url");
    const csrf = crypto.randomBytes(24).toString("base64url");
    const now = Date.now();
    await store.insert("nvsessions", {
      partitionKey: "s",
      rowKey: hashKey(sid, 64), // only the hash is stored: a copy of the table cannot be replayed as cookies
      userKey: user.key,
      csrf,
      provider: user.provider,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + a.sessionHours * 3600_000).toISOString(),
      createdOn: config.instance.name,
    });
    res.cookie(COOKIE, sid, cookieOpts(req, a.sessionHours * 3600_000));
    return csrf;
  }

  async function loadSession(sid) {
    const id = hashKey(sid, 64);
    const hit = cache.get(id);
    if (hit && Date.now() - hit.at < SESSION_CACHE_MS) return hit;
    const session = await store.get("nvsessions", "s", id);
    let user = null;
    if (session && Date.parse(session.expiresAt) > Date.now()) {
      user = publicUser(await store.get("nvusers", "u", Buffer.from(session.userKey, "utf8").toString("base64url")));
    }
    const entry = { at: Date.now(), id, session: user ? session : null, user };
    cache.set(id, entry);
    if (cache.size > 5000) cache.clear();
    return entry;
  }

  // Sets req.user (or null). Runs for every /api and /auth request.
  async function load(req, _res, next) {
    try {
      req.user = null;
      if (a.mode === "easyauth") {
        const p = parseEasyAuthPrincipal(req);
        if (p) {
          const allowed = !a.allowedUsers.length || a.allowedUsers.includes(p.email) || a.allowedUsers.includes(p.name.toLowerCase());
          if (!allowed) {
            req.user = { forbidden: true, email: p.email };
          } else {
            const u = await users.ensure(`easyauth:${p.id}`, { provider: "easyauth", displayName: p.displayName, email: p.email });
            req.user = { ...u, sid: `ea:${p.id}`, csrf: b64url(hmac(secret, `csrf:ea:${p.id}`)) };
          }
        }
        return next();
      }
      const sid = parseCookies(req.headers.cookie)[COOKIE];
      if (sid && sid.length <= 100) {
        const entry = await loadSession(sid);
        if (entry.user) req.user = { ...entry.user, sid: entry.id, csrf: entry.session.csrf };
      }
      next();
    } catch (err) {
      next(err.code === "STATE_UNAVAILABLE" ? err : new AppError(503, "STATE_UNAVAILABLE", "Sign-in service temporarily unavailable."));
    }
  }

  function requireAuth(req, _res, next) {
    const u = req.user;
    if (!u) return next(new AppError(401, "UNAUTHENTICATED", "Please sign in."));
    if (u.forbidden) return next(new AppError(403, "FORBIDDEN", "Your account is not allowed to use this vault."));
    if (u.status === "suspended") {
      audit(req, { type: "access.denied", outcome: "failure", user: u.key, detail: "account suspended" });
      return next(new AppError(403, "ACCOUNT_SUSPENDED", "Your account is suspended. Contact an administrator."));
    }
    next();
  }

  const requirePermission = (permission) => (req, _res, next) => {
    if (can(req.user, permission)) return next();
    audit(req, { type: "access.denied", outcome: "failure", user: req.user?.key, detail: `missing permission ${permission} for ${req.method} ${req.baseUrl}${req.path}` });
    next(new AppError(403, "FORBIDDEN", "You do not have permission to do this."));
  };

  function requireCsrf(req, _res, next) {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
    const origin = req.get("origin");
    if (origin) {
      const host = req.get("x-forwarded-host") && config.trustProxy ? req.get("x-forwarded-host") : req.get("host");
      let ok = false;
      try { ok = new URL(origin).host === host; } catch { ok = false; }
      if (!ok) return next(new AppError(403, "BAD_ORIGIN", "Cross-site request blocked."));
    }
    const u = req.user;
    if (!u || u.forbidden) return next(); // requireAuth rejects it
    const given = Buffer.from(String(req.get("x-csrf-token") || ""));
    const expected = Buffer.from(String(u.csrf || ""));
    if (!expected.length || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
      return next(new AppError(403, "CSRF", "Security token missing or invalid. Reload the page and try again."));
    }
    next();
  }

  // ---------- routes ----------
  const router = express.Router();

  router.get("/config", (_req, res) => {
    res.json({
      mode: a.mode,
      loginUrl: a.mode === "easyauth" ? "/.auth/login/aad?post_login_redirect_uri=/" : a.mode === "entra" ? "/auth/login" : null,
      instance: config.instance.name,
    });
  });

  router.get("/me", requireAuth, (req, res) => {
    const u = req.user;
    const { csrf, sid, ...safe } = u;
    res.json({ user: safe, csrfToken: csrf, mode: a.mode, permissions: Object.keys(require("./identity/users").PERMISSIONS).filter((p) => can(u, p)) });
  });

  // Cheap authenticated + CSRF-protected call used by the failover test to prove
  // that both the session and its CSRF token still work on the other VM.
  router.post("/session-check", requireAuth, (req, res) => {
    res.json({ ok: true, user: req.user.key, instance: config.instance.name });
  });

  router.post("/login", express.json({ limit: "4kb" }), async (req, res, next) => {
    try {
      if (a.mode !== "local") throw new AppError(404, "NOT_FOUND", "Use Microsoft sign-in.");
      const { username, password } = req.body || {};
      if (typeof username !== "string" || typeof password !== "string" || username.length > 100 || password.length > 200 || !username) {
        throw new AppError(400, "BAD_REQUEST", "Username and password are required.");
      }
      const user = await users.verifyLocal(username, password);
      if (!user) {
        audit(req, { type: "login", outcome: "failure", user: `local:${username.toLowerCase().slice(0, 60)}`, detail: "bad credentials" });
        throw new AppError(401, "BAD_CREDENTIALS", "Incorrect username or password.");
      }
      if (user.status === "suspended") {
        audit(req, { type: "login", outcome: "failure", user: user.key, detail: "account suspended" });
        throw new AppError(403, "ACCOUNT_SUSPENDED", "Your account is suspended. Contact an administrator.");
      }
      const csrfToken = await createSession(req, res, user);
      audit(req, { type: "login", outcome: "success", user: user.key });
      res.json({ user: { name: user.name, provider: "local", roles: user.roles }, csrfToken });
    } catch (err) {
      if (err.code === "TOO_MANY_ATTEMPTS") audit(req, { type: "login", outcome: "failure", user: `local:${String(req.body?.username || "").toLowerCase().slice(0, 60)}`, detail: "locked out" });
      next(err);
    }
  });

  router.post("/logout", requireAuth, requireCsrf, async (req, res, next) => {
    try {
      if (a.mode !== "easyauth") {
        await store.remove("nvsessions", "s", req.user.sid);
        cache.delete(req.user.sid);
        res.clearCookie(COOKIE, cookieOpts(req));
      }
      audit(req, { type: "logout", outcome: "success", user: req.user.key });
      const origin = `${req.protocol}://${req.get("host")}`;
      const redirect = a.mode === "easyauth" ? "/.auth/logout?post_logout_redirect_uri=/login.html" : a.mode === "entra" ? entraClient.logoutUrl(`${origin}/login.html`) : "/login.html";
      res.json({ ok: true, redirect });
    } catch (err) {
      next(err);
    }
  });

  // Entra ID (browser redirects, not JSON) — mounted at /auth
  const oidc = express.Router();
  oidc.get("/login", async (req, res, next) => {
    try {
      if (a.mode !== "entra") throw new AppError(404, "NOT_FOUND", "Microsoft sign-in is not enabled.");
      const state = crypto.randomBytes(16).toString("base64url");
      const nonce = crypto.randomBytes(16).toString("base64url");
      const { url, verifier } = await entraClient.start({ state, nonce });
      // Signed (not stored) so the callback can land on EITHER VM.
      res.cookie(OIDC_COOKIE, signSession({ state, nonce, verifier, exp: Date.now() + 10 * 60_000 }, secret), { ...cookieOpts(req, 10 * 60_000), sameSite: "lax" });
      res.redirect(302, url);
    } catch (err) {
      next(err);
    }
  });

  oidc.get("/callback", async (req, res) => {
    const fail = (code, detail) => {
      audit(req, { type: "login", outcome: "failure", user: null, detail: `entra: ${detail || code}` });
      res.clearCookie(OIDC_COOKIE, { ...cookieOpts(req), sameSite: "lax" });
      res.redirect(302, `/login.html?error=${encodeURIComponent(code)}`);
    };
    try {
      if (a.mode !== "entra") return fail("not_enabled");
      if (req.query.error) return fail("entra_error", String(req.query.error).slice(0, 60));
      const saved = verifySession(parseCookies(req.headers.cookie)[OIDC_COOKIE], secret);
      if (!saved || typeof req.query.state !== "string" || req.query.state !== saved.state) return fail("state_mismatch");
      if (typeof req.query.code !== "string" || req.query.code.length > 4096) return fail("missing_code");
      const claims = await entraClient.finish({ code: req.query.code, verifier: saved.verifier });
      if (claims.nonce !== saved.nonce) return fail("nonce_mismatch");
      if (!claims.oid || String(claims.tid).toLowerCase() !== config.entra.tenantId.toLowerCase()) return fail("wrong_tenant");
      const oid = String(claims.oid).toLowerCase();
      const isBootstrapAdmin = config.entra.adminObjectIds.includes(oid);
      let user = await users.ensure(`entra:${claims.tid}:${oid}`, { provider: "entra", displayName: claims.name, email: claims.email, roles: isBootstrapAdmin ? ["admin", "user"] : ["user"] });
      if (isBootstrapAdmin && !user.roles.includes("admin")) user = await users.setRoles(user.key, [...user.roles, "admin"], {});
      if (user.status === "suspended") return fail("suspended", "account suspended");
      await createSession(req, res, user);
      await users.touchLogin(user.key);
      res.clearCookie(OIDC_COOKIE, { ...cookieOpts(req), sameSite: "lax" });
      audit(req, { type: "login", outcome: "success", user: user.key, detail: "entra" });
      res.redirect(302, "/");
    } catch (err) {
      logger?.warn("entra sign-in failed", { error: err });
      fail("signin_failed", err.errorCode || err.code);
    }
  });

  if (a.generatedSecret) logger?.warn("SESSION_SECRET not set – using a temporary random secret");
  return { router, oidc, load, requireAuth, requireCsrf, requirePermission, createSession, cache };
}

module.exports = { createAuth, hashPassword, verifyPassword, signSession, verifySession, parseCookies, parseEasyAuthPrincipal, SESSION_CACHE_MS };
