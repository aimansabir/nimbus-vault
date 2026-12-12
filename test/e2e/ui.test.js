// BROWSER (end-to-end) tests: a real browser drives the real UI, backed by the
// real server, Azurite Blob storage and Azurite Table storage (shared state).
// Uses playwright-core with the Microsoft Edge (or Chrome) already installed –
// no browser download. Skips itself if neither browser is available.
// Screenshots of every page at desktop, tablet and mobile size are written to
// evidence/screenshots/ (used by UI_UX_REVIEW.md).
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { chromium } = require("playwright-core");
const { startAzurite } = require("../helpers/azurite");
const { startTestServer, TEST_PASSWORD } = require("../helpers/server");

const SAMPLES_DIR = path.join(__dirname, "..", "..", "sample-files");
const SHOTS = path.join(__dirname, "..", "..", "evidence", "screenshots");
const PAGES = ["overview", "files", "file-security", "incidents", "quarantine", "recovery", "infrastructure", "monitoring", "access", "settings"];
const VIEWPORTS = { desktop: { width: 1400, height: 900 }, tablet: { width: 768, height: 1024 }, mobile: { width: 375, height: 812 } };

async function launch() {
  for (const channel of ["msedge", "chrome"]) {
    try { return await chromium.launch({ channel, headless: true }); } catch { /* try next */ }
  }
  return null;
}

test("Nimbus Vault UI", { timeout: 300_000 }, async (t) => {
  if (!fs.existsSync(path.join(SAMPLES_DIR, "cloud-photo.png"))) require("../../scripts/make-samples");
  const browser = await launch();
  if (!browser) return t.skip("No Edge/Chrome installed for browser tests");
  const az = await startAzurite({ versioning: true });
  const srv = await startTestServer({ env: { AZURE_STORAGE_CONNECTION_STRING: az.connectionString, CREATE_CONTAINER_IF_MISSING: "true", MAX_UPLOAD_MB: "5", STATE_STORE: "table" } });
  await srv.storage.ensureContainer();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nimbus-e2e-"));
  fs.mkdirSync(SHOTS, { recursive: true });
  t.after(async () => { await browser.close(); await srv.close(); await az.stop(); fs.rmSync(tmp, { recursive: true, force: true }); });

  const context = await browser.newContext({ acceptDownloads: true, viewport: VIEWPORTS.desktop });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  const toast = (text) => page.locator(".toast", { hasText: text }).first();
  const row = (name) => page.locator(`#list tr[data-id$="/${name}"]`);
  const sample = (n) => path.join(SAMPLES_DIR, n);

  await t.test("unauthenticated visitors are sent to the sign-in page", async () => {
    await page.goto(srv.baseUrl + "/");
    await page.waitForURL("**/login.html");
    assert.ok(await page.locator("#loginForm").isVisible());
  });

  await t.test("wrong password shows an error; right password signs in", async () => {
    await page.fill("#username", "tester");
    await page.fill("#password", "not-the-password");
    await page.click("#loginBtn");
    await page.locator("#loginError").waitFor({ state: "visible" });
    assert.match(await page.locator("#loginError").textContent(), /Incorrect username or password/);
    await page.fill("#password", TEST_PASSWORD);
    await page.click("#loginBtn");
    await page.waitForURL(srv.baseUrl + "/");
    await page.locator("#view h1", { hasText: "Welcome" }).waitFor();
    assert.equal(await page.locator("#userName").textContent(), "tester");
    await page.locator("#connStatus.conn-ok").waitFor();
  });

  await t.test("administrators see nine pages in the navigation (Settings is in the user menu)", async () => {
    assert.equal(await page.locator("#nav a").count(), 9);
  });

  await t.test("upload several files with progress", async () => {
    await page.click("#nav a[data-page=files]");
    await page.locator("h1", { hasText: "My Files" }).waitFor();
    await page.setInputFiles("#fileInput", [sample("cloud-photo.png"), sample("notes.txt"), sample("project-brief.pdf")]);
    for (const n of ["cloud-photo.png", "notes.txt", "project-brief.pdf"]) await row(n).waitFor();
    assert.ok((await page.locator(".queue li.done").count()) >= 1);
  });

  await t.test("unsupported and oversized files are refused with clear messages", async () => {
    const exe = path.join(tmp, "tool.exe");
    fs.writeFileSync(exe, "MZ fake exe");
    const big = path.join(tmp, "huge.zip");
    fs.writeFileSync(big, Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.alloc(6 * 1024 * 1024)]));
    await page.setInputFiles("#fileInput", [exe, big]);
    await toast("larger than 5 MB").waitFor();
    const fail = page.locator(".queue li.failed", { hasText: "tool.exe" });
    await fail.waitFor();
    assert.match(await fail.textContent(), /not a supported file type/);
  });

  await t.test("a duplicate offers 'Keep both', which stores a renamed copy", async () => {
    await page.setInputFiles("#fileInput", sample("notes.txt"));
    const keep = page.locator(".queue li.failed button", { hasText: "Keep both" });
    await keep.waitFor();
    await keep.click();
    await row("notes (1).txt").waitFor();
  });

  await t.test("image preview loads from Blob Storage through a SAS URL", async () => {
    await row("cloud-photo.png").locator("[data-act=preview]").click();
    const img = page.locator("dialog .preview img");
    await img.waitFor();
    await page.waitForFunction(() => document.querySelector("dialog .preview img")?.naturalWidth > 0);
    assert.match(await img.getAttribute("src"), /^http:\/\/127\.0\.0\.1:\d+\/devstoreaccount1\/uploads\/users\/[0-9a-f]{16}\/cloud-photo\.png\?.*sig=/);
    await page.screenshot({ path: path.join(SHOTS, "desktop-preview.png") });
    await page.keyboard.press("Escape");
  });

  await t.test("text preview is rendered as plain text", async () => {
    await row("notes.txt").locator("[data-act=preview]").click();
    await page.locator("dialog pre.text-preview").waitFor();
    assert.equal(await page.locator("dialog pre.text-preview").textContent(), fs.readFileSync(sample("notes.txt"), "utf8"));
    await page.keyboard.press("Escape");
  });

  await t.test("download returns byte-identical content with the original name", async () => {
    const [dl] = await Promise.all([page.waitForEvent("download"), row("project-brief.pdf").locator("[data-act=download]").click()]);
    const out = path.join(tmp, "dl.pdf");
    await dl.saveAs(out);
    assert.ok(fs.readFileSync(out).equals(fs.readFileSync(sample("project-brief.pdf"))));
    assert.equal(dl.suggestedFilename(), "project-brief.pdf");
  });

  await t.test("share link is a read-only, expiring SAS URL that works", async () => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
    await row("cloud-photo.png").locator("[data-act=share]").click();
    const box = page.locator("dialog textarea.linkbox");
    await box.waitFor();
    const url = await box.inputValue();
    assert.match(url, /sp=r&/);
    assert.match(url, /sig=/);
    assert.equal((await fetch(url)).status, 200);
    assert.match(await page.locator("dialog").textContent(), /expires at/);
    await page.locator("dialog button", { hasText: "Done" }).click();
  });

  await t.test("new version, version history and restore", async () => {
    await row("notes.txt").locator("[data-act=details]").click();
    await page.locator("dialog h3", { hasText: "Versions" }).waitFor();
    const v2 = path.join(tmp, "notes.txt");
    fs.writeFileSync(v2, "version two\n");
    await page.setInputFiles("dialog #verInput", v2);
    await page.locator(".queue li.done", { hasText: "new version" }).waitFor();
    await row("notes.txt").locator("[data-act=details]").click();
    await page.locator("dialog [data-vact=restore]").first().waitFor();
    assert.equal(await page.locator("dialog tbody tr").count(), 2);
    await page.locator("dialog [data-vact=restore]").first().click();
    await page.locator("dialog", { hasText: "Restore this version?" }).locator("button", { hasText: "Restore" }).click();
    await toast("Version restored").waitFor();
    const id = await row("notes.txt").getAttribute("data-id");
    const text = await (await page.request.get(`${srv.baseUrl}/api/files/${encodeURIComponent(id)}/text`)).text();
    assert.equal(text, fs.readFileSync(sample("notes.txt"), "utf8"));
  });

  await t.test("delete asks for confirmation; Recently deleted can recover it", async () => {
    await row("notes (1).txt").locator("[data-act=delete]").click();
    await page.locator("dialog button", { hasText: "Delete" }).click();
    await toast("recoverable").waitFor();
    const trashRow = page.locator("#trash tr", { hasText: "notes (1).txt" });
    await trashRow.waitFor();
    await trashRow.locator("[data-act=recover]").click();
    await toast("Recovered").waitFor();
    await row("notes (1).txt").waitFor();
  });

  await t.test("hostile blob names (e.g. uploaded via the Portal) cannot run script (XSS)", async () => {
    const evilName = `<img src=x onerror="window.__xss=1">'".txt`;
    await srv.storage.container.getBlockBlobClient(evilName).upload("x", 1);
    await page.click("#refresh");
    await page.locator("#list .fname", { hasText: "<img src=x" }).waitFor();
    await page.waitForTimeout(500);
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    assert.equal(await page.locator("#list img[src=x]").count(), 0);
    await srv.storage.container.getBlockBlobClient(evilName).delete({ deleteSnapshots: "include" });
  });

  await t.test("server errors are shown, not hidden", async () => {
    await page.route("**/api/files", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Azure Storage is unreachable right now. Try again shortly.", code: "STORAGE_UNAVAILABLE" }) }));
    await page.click("#refresh");
    await page.locator("#list .error-panel", { hasText: "unreachable" }).waitFor();
    await page.unroute("**/api/files");
    await page.click("#refresh");
    await row("cloud-photo.png").waitFor();
  });

  await t.test("every page renders without errors at desktop, tablet and mobile size", async () => {
    for (const [vpName, vp] of Object.entries(VIEWPORTS)) {
      await page.setViewportSize(vp);
      for (const p of PAGES) {
        await page.goto(`${srv.baseUrl}/#/${p}`);
        await page.locator("#view h1").waitFor();
        await page.waitForFunction(() => !document.querySelector("#view .page-loading, #view .skeleton"), null, { timeout: 15000 }).catch(() => {});
        assert.equal(await page.locator("#view .error-panel").count(), 0, `${p} @ ${vpName} shows an error`);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        assert.ok(overflow <= 1, `${p} @ ${vpName} scrolls horizontally by ${overflow}px`);
        await page.evaluate(() => document.querySelectorAll(".toast").forEach((x) => x.remove())); // clean screenshots
        await page.screenshot({ path: path.join(SHOTS, `${vpName}-${p}.png`), fullPage: vpName === "desktop" });
      }
    }
    await page.setViewportSize(VIEWPORTS.desktop);
  });

  await t.test("mobile navigation opens from the menu button", async () => {
    await page.setViewportSize(VIEWPORTS.mobile);
    await page.goto(`${srv.baseUrl}/#/overview`);
    await page.locator("#menuBtn").click();
    await page.locator("#nav a[data-page=files]").click();
    await page.locator("h1", { hasText: "My Files" }).waitFor();
    await page.setViewportSize(VIEWPORTS.desktop);
  });

  await t.test("a storage user sees only their pages and cannot open admin pages", async () => {
    const admin = srv.client();
    await admin.login();
    assert.equal((await admin.post("/api/admin/users", { json: { username: "bob", password: "bob-long-password-1", roles: ["user"] } })).status, 201);
    const ctx2 = await browser.newContext({ viewport: VIEWPORTS.desktop });
    const p2 = await ctx2.newPage();
    await p2.goto(`${srv.baseUrl}/login.html`);
    await p2.fill("#username", "bob");
    await p2.fill("#password", "bob-long-password-1");
    await p2.click("#loginBtn");
    await p2.locator("#view h1", { hasText: "Welcome" }).waitFor();
    const pages = await p2.locator("#nav a").evaluateAll((as) => as.map((a) => a.dataset.page));
    assert.deepEqual(pages, ["overview", "files", "recovery"]);
    await p2.goto(`${srv.baseUrl}/#/access`);
    await p2.waitForURL("**/#/overview");
    await p2.click("#nav a[data-page=files]");
    await p2.locator("h1", { hasText: "My Files" }).waitFor();
    await p2.locator("#list .empty").waitFor();
    const seen = await p2.locator("tr[data-id]").evaluateAll((rs) => rs.map((r) => r.dataset.id));
    assert.deepEqual(seen.filter((id) => id.startsWith("users/")), [], "bob cannot see tester's files");
    await p2.screenshot({ path: path.join(SHOTS, "desktop-user-files.png") });
    await ctx2.close();
  });

  await t.test("sign out ends the session", async () => {
    await page.goto(`${srv.baseUrl}/#/overview`);
    await page.locator("#view h1", { hasText: "Welcome" }).waitFor();
    await page.click("#userBtn");
    await page.click("#logoutBtn");
    await page.waitForURL("**/login.html");
    assert.equal(await page.evaluate(async () => (await fetch("/api/files")).status), 401);
  });

  await t.test("no uncaught JavaScript errors", () => {
    assert.deepEqual(pageErrors, []);
  });
});
