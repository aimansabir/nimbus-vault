// Application share links for the private-network profile (DOWNLOAD_MODE=proxy).
//
// With a Private Endpoint and public network access disabled, a browser on the
// internet cannot reach Blob Storage even with a valid SAS. Downloads are then
// streamed by the VMs over the private network, and sharing uses app-signed
// links: /s/<token>. Unlike a SAS, the link is checked on EVERY use, so it stops
// working as soon as the creator is suspended or restricted, or the file changes.
"use strict";

const { signSession, verifySession } = require("../auth");

function createShareLinks(secret) {
  return {
    create({ path, user, etag, minutes }) {
      const exp = Date.now() + minutes * 60_000;
      return { token: signSession({ k: "share", p: path, u: user.key, e: etag || null, exp }, secret), expiresOn: new Date(exp).toISOString() };
    },
    verify(token) {
      const p = verifySession(token, secret);
      return p && p.k === "share" && typeof p.p === "string" ? p : null;
    },
  };
}

module.exports = { createShareLinks };
