// Nimbus Vault — sign-in page
(async () => {
  const $ = (s) => document.querySelector(s);

  // Already signed in? Go straight to the vault.
  try {
    const me = await fetch("/api/auth/me", { credentials: "same-origin" });
    if (me.ok) { location.replace("/"); return; }
  } catch { /* offline: show the form anyway */ }

  let mode = "local";
  try {
    const cfg = await (await fetch("/api/auth/config")).json();
    mode = cfg.mode;
    if (cfg.loginUrl) $("#msLogin").href = cfg.loginUrl;
  } catch { /* default to local form */ }

  const problem = new URLSearchParams(location.search).get("error");
  if (problem) {
    $("#loginError").textContent = problem === "suspended" ? "Your account is suspended. Contact your administrator." : problem === "wrong_tenant" ? "This Microsoft account belongs to an organisation that cannot use Nimbus Vault." : "Sign-in failed. Please try again.";
    $("#loginError").hidden = false;
  }
  if (mode === "easyauth" || mode === "entra") {
    $("#msLogin").hidden = false;
    return;
  }

  const form = $("#loginForm");
  form.hidden = false;
  $("#username").focus();

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("#loginError");
    const btn = $("#loginBtn");
    err.hidden = true;
    const username = $("#username").value.trim();
    const password = $("#password").value;
    if (!username || !password) {
      err.textContent = "Enter your username and password.";
      err.hidden = false;
      return;
    }
    btn.disabled = true;
    btn.textContent = "Signing in…";
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ username, password }),
      });
      if (res.ok) { location.replace("/"); return; }
      const body = await res.json().catch(() => ({}));
      err.textContent = body.error || `Sign-in failed (HTTP ${res.status}).`;
      err.hidden = false;
      $("#password").value = "";
      $("#password").focus();
    } catch {
      err.textContent = "Network error — is the server running?";
      err.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = "Sign in";
    }
  });
})();
