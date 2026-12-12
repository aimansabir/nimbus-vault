// Microsoft Entra ID sign-in for the VM deployment (OpenID Connect
// authorization-code flow with PKCE, using Microsoft's MSAL library).
//
//   1. /auth/login     → redirect to login.microsoftonline.com with a random
//                        state, nonce and PKCE challenge
//   2. Entra ID        → signs the user in, redirects back with a one-time code
//   3. /auth/callback  → the server redeems the code over HTTPS with its client
//                        secret + PKCE verifier and reads the ID token claims.
//
// The app keeps only the claims it needs (tenant, object ID, name, e-mail).
// No access or refresh token is stored anywhere.
"use strict";

function createEntraClient(entra, { logger } = {}) {
  const msal = require("@azure/msal-node");
  const app = new msal.ConfidentialClientApplication({
    auth: {
      clientId: entra.clientId,
      authority: `https://login.microsoftonline.com/${entra.tenantId}`,
      clientSecret: entra.clientSecret,
    },
    system: { loggerOptions: { piiLoggingEnabled: false, logLevel: msal.LogLevel.Warning, loggerCallback: (_l, m) => logger?.debug("msal", { m }) } },
  });
  const pkce = new msal.CryptoProvider();
  const scopes = ["openid", "profile", "email"];

  return {
    async start({ state, nonce }) {
      const { verifier, challenge } = await pkce.generatePkceCodes();
      const url = await app.getAuthCodeUrl({
        scopes,
        redirectUri: entra.redirectUri,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        state,
        nonce,
        responseMode: "query",
        prompt: "select_account",
      });
      return { url, verifier };
    },
    async finish({ code, verifier }) {
      const r = await app.acquireTokenByCode({ code, scopes, redirectUri: entra.redirectUri, codeVerifier: verifier });
      const c = r.idTokenClaims || {};
      return { tid: c.tid, oid: c.oid, nonce: c.nonce, name: c.name, email: c.preferred_username || c.email || null };
    },
    logoutUrl: (postLogout) =>
      `https://login.microsoftonline.com/${entra.tenantId}/oauth2/v2.0/logout?post_logout_redirect_uri=${encodeURIComponent(postLogout)}`,
  };
}

module.exports = { createEntraClient };
