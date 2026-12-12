// Builds the Express application. server.js creates all services and calls
// createApp(); the tests do the same with test doubles.
//
// Route map
//   /health/live  /health/ready  /healthz   load balancer & platform probes (public, no details)
//   /api/instance                            which instance answered (public, safe fields only)
//   /auth/login  /auth/callback              Microsoft Entra ID sign-in (AUTH_MODE=entra)
//   /s/<token>                               app share links (DOWNLOAD_MODE=proxy only)
//   /api/auth/*                              session, local sign-in, logout
//   /api/*                                   everything else: signed-in users only, CSRF-protected
"use strict";

const path = require("path");
const crypto = require("crypto");
const express = require("express");
const helmet = require("helmet");
const multer = require("multer");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const { AppError } = require("./errors");
const { fileRoutes } = require("./routes/files");
const { securityRoutes } = require("./routes/security");
const { operationsRoutes } = require("./routes/operations");
const { contentDisposition } = require("./names");
const { describeName } = require("./fileTypes");

function createApp(ctx) {
  const { config, storage, auth, logger, instances, readiness, recovery, shareLinks, activity, users } = ctx;
  const app = express();
  app.set("trust proxy", config.trustProxy);
  app.disable("x-powered-by");
  ctx.state ||= { versioningObserved: false, softDelete: undefined };

  // ---------- security headers ----------
  const proxy = config.downloadMode === "proxy";
  const blobOrigins = proxy ? [] : [storage.blobOrigin, ...(recovery?.secondary ? [recovery.secondary.blobOrigin] : [])];
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          styleSrcAttr: ["'unsafe-inline'"], // per-element CSS variables only; never scripts
          fontSrc: ["'self'"],
          imgSrc: ["'self'", "data:", ...blobOrigins],
          mediaSrc: ["'self'", ...blobOrigins],
          frameSrc: ["'self'", ...blobOrigins], // PDF preview
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
          upgradeInsecureRequests: config.isProduction ? [] : null,
        },
      },
      referrerPolicy: { policy: "no-referrer" },
    })
  );

  // ---------- correlation id + instance tag + request log ----------
  app.use((req, res, next) => {
    const given = req.get("x-request-id");
    req.id = given && /^[A-Za-z0-9-]{8,64}$/.test(given) ? given : crypto.randomUUID();
    res.set("X-Request-Id", req.id);
    next();
  });
  if (instances) app.use(instances.middleware);
  app.use((req, res, next) => {
    const start = process.hrtime.bigint();
    res.on("finish", () => {
      if (!req.path.startsWith("/api/") && !req.path.startsWith("/auth/") && res.statusCode < 400) return;
      if (req.path.startsWith("/health")) return;
      logger.info("request", { method: req.method, path: req.path, status: res.statusCode, ms: Number((process.hrtime.bigint() - start) / 1000000n), user: req.user?.key || null, correlationId: req.id });
    });
    next();
  });

  // ---------- health (public, reveal nothing) ----------
  // live:  the process is running (systemd/watchdog use this)
  // ready: this instance can serve users right now (the LOAD BALANCER probe).
  //        Only REQUIRED dependencies count (Blob Storage + shared state);
  //        optional services (Sentinel, App Insights, …) never fail readiness,
  //        so an optional outage cannot take both VMs out of the backend pool.
  app.get("/health/live", (_req, res) => res.json({ status: "live" }));
  app.get("/health/ready", async (_req, res) => {
    const r = await readiness();
    res.status(r.ready ? 200 : 503).json({ status: r.ready ? "ready" : "not-ready", checks: r.checks });
  });
  app.get("/healthz", (_req, res) => res.json({ status: "ok" })); // App Service compatibility

  // Let's Encrypt HTTP-01 challenge. scripts/issue-certificate.js stores the
  // answer in the SHARED table, so whichever VM the load balancer picks can
  // reply. Only well-formed, unexpired tokens are answered; nothing else.
  app.get("/.well-known/acme-challenge/:token", async (req, res) => {
    const token = String(req.params.token);
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(token) || !ctx.store) return res.status(404).end();
    const row = await ctx.store.get("nvconfig", "acme", token).catch(() => null);
    if (!row?.keyAuthorization || !(Date.parse(row.expiresAt) > Date.now())) return res.status(404).end();
    res.type("text/plain").send(String(row.keyAuthorization));
  });

  app.get("/api/instance", async (_req, res) => {
    res.set("Cache-Control", "no-store");
    const r = await readiness();
    res.json({ instance: config.instance.name, ready: r.ready, uptimeSeconds: instances ? instances.uptimeSeconds() : Math.round(process.uptime()), startedAt: instances?.startedAt?.toISOString() || null, version: config.version, profile: config.profile, time: new Date().toISOString() });
  });

  // ---------- rate limits ----------
  // Per instance (in memory). Sign-in lockout is shared through the user table.
  const keyFor = (req) => (req.user && !req.user.forbidden ? `u:${req.user.key}` : `ip:${ipKeyGenerator(req.ip || "unknown")}`);
  const tooMany = (_req, _res, next) => next(new AppError(429, "RATE_LIMITED", "Too many requests. Please slow down and try again in a few minutes."));
  const limiters = {
    api: rateLimit({ windowMs: 5 * 60_000, limit: config.rateLimit.apiPerFiveMinutes, keyGenerator: keyFor, standardHeaders: "draft-8", legacyHeaders: false, handler: tooMany }),
    upload: rateLimit({ windowMs: 15 * 60_000, limit: 300, keyGenerator: keyFor, standardHeaders: "draft-8", legacyHeaders: false, handler: tooMany }),
    login: rateLimit({ windowMs: 15 * 60_000, limit: 20, skipSuccessfulRequests: true, standardHeaders: "draft-8", legacyHeaders: false, handler: (_req, _res, next) => next(new AppError(429, "TOO_MANY_ATTEMPTS", "Too many failed sign-in attempts. Wait 15 minutes and try again.")) }),
  };
  ctx.limiters = limiters;

  // ---------- Entra ID browser redirects ----------
  app.use("/auth", (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); }, auth.oidc);

  // ---------- app share links (private-network profile) ----------
  app.get("/s/:token", async (req, res, next) => {
    try {
      if (!proxy) throw new AppError(404, "NOT_FOUND", "Not found.");
      const p = shareLinks.verify(req.params.token);
      if (!p) throw new AppError(410, "LINK_EXPIRED", "This link is invalid or has expired.");
      const creator = await users.find(p.u);
      if (!creator || creator.status !== "active" || creator.restrictions.sasBlocked) throw new AppError(410, "LINK_REVOKED", "This link is no longer valid.");
      const source = await recovery.readStorage();
      const props = await source.getProperties(p.p);
      if (p.e && props.etag !== p.e) throw new AppError(410, "LINK_STALE", "The file has changed since this link was created.");
      if (config.scan.mode !== "off" && props.metadata?.nvscan !== "clean") throw new AppError(409, "NOT_VERIFIED", "File not verified.");
      const { stream, size } = await source.downloadStream(p.p);
      activity.record({ user: p.u, type: "share-link.used", file: p.p, ip: req.ip, correlationId: req.id });
      res.set({ "Content-Type": props.contentType || describeName(p.p).mime, "Content-Length": String(size), "Content-Disposition": contentDisposition("attachment", p.p.split("/").pop()), "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store" });
      stream.pipe(res);
    } catch (err) {
      next(err);
    }
  });

  // ---------- API ----------
  app.use("/api", (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  app.use("/api", auth.load);
  app.use("/api", limiters.api, auth.requireCsrf);
  app.use("/api/auth/login", limiters.login);
  app.use("/api/auth", auth.router);
  app.use("/api", auth.requireAuth);
  app.use("/api", fileRoutes(ctx));
  app.use("/api/security", securityRoutes(ctx));
  app.use("/api", operationsRoutes(ctx));
  app.use("/api", (_req, _res, next) => next(new AppError(404, "NOT_FOUND", "Unknown API endpoint.")));

  // ---------- static frontend ----------
  app.use(
    express.static(path.join(__dirname, "..", "public"), {
      setHeaders: (res, file) => { if (file.endsWith(".html") || file.endsWith(".js")) res.set("Cache-Control", "no-cache"); },
    })
  );

  // ---------- errors ----------
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    let e = err;
    if (err instanceof multer.MulterError) {
      const map = {
        LIMIT_FILE_SIZE: [413, "TOO_LARGE", `File too large. The limit is ${config.maxUploadMb} MB per file.`],
        LIMIT_FILE_COUNT: [400, "TOO_MANY_FILES", `Too many files. Upload at most ${config.maxFilesPerUpload} at once.`],
        LIMIT_UNEXPECTED_FILE: [400, "UNEXPECTED_FIELD", "Send files in the 'files' field (one file for a new version)."],
      };
      const [status, code, msg] = map[err.code] || [400, "BAD_UPLOAD", "The upload request was not valid."];
      e = new AppError(status, code, msg);
      if (req.uploadPlan) activity.record({ type: "upload", outcome: "failure", user: req.user?.key, file: null, detail: code, correlationId: req.id });
    } else if (err.type === "entity.parse.failed") {
      e = new AppError(400, "MALFORMED_JSON", "Malformed JSON body.");
    } else if (err.type === "entity.too.large") {
      e = new AppError(413, "BODY_TOO_LARGE", "Request body too large.");
    } else if (/Unexpected end of form|Malformed part header|Boundary not found|Request aborted|Request closed/i.test(err.message || "")) {
      e = new AppError(400, "MALFORMED_UPLOAD", "The upload was interrupted or malformed.");
    } else if (!(err instanceof AppError)) {
      logger.error("unhandled error", { path: req.path, error: err, correlationId: req.id });
      e = new AppError(500, "INTERNAL", "Unexpected server error.");
    }
    if (e.status >= 500) logger.warn("request failed", { path: req.path, code: e.code, correlationId: req.id });
    if (res.headersSent) return res.destroy();
    const body = { error: e.message, code: e.code, requestId: req.id };
    if (req.uploadCommitted?.length) body.stored = req.uploadCommitted.map((c) => ({ ...c, name: c.name.split("/").pop() }));
    res.status(e.status).json(body);
  });

  return app;
}

module.exports = { createApp };
