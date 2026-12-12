# UI/UX review

**Method:**
- Playwright (headless Edge) renders all 10 pages at desktop 1400×900, tablet 768×1024 and mobile 375×812. Screenshots go to `evidence/screenshots/`.
- Each page and viewport is checked for horizontal overflow and page errors.
- I reviewed the screenshots by eye.
- No user study was done; see the limits at the end.

## Pages and roles

| Page | User | Analyst | Admin | Purpose |
|---|:-:|:-:|:-:|---|
| Overview | ✔ | ✔ | ✔ | KPIs, recent activity, service status |
| My Files | ✔ | ✔ (shared library) | ✔ | Upload (progress, conflicts: keep both / new version), preview, download, share, versions, tiers, delete/recover |
| File Security | | ✔ | ✔ | Scan state per file |
| Security Incidents | | ✔ | ✔ | Sentinel incidents, SOAR actions, approvals (admin) |
| Quarantine | | ✔ | ✔ | Metadata only, no download |
| Recovery Center | ✔ (own) | ✔ | ✔ | Recently deleted, replica status, recovery mode (admin) |
| Cloud Infrastructure | | ✔ | ✔ | App view (heartbeats) and Azure view (ARM/Monitor), shown separately |
| Monitoring & Analytics | | ✔ | ✔ | Activity analytics, storage by tier, **estimated** cost, Azure metrics |
| Access Control | | | ✔ | Users, roles, suspend/restore |
| Settings | ✔ | ✔ | ✔ | Theme, session info, deployment profile |

Navigation is built from the permissions the server returns. A hidden page is also refused by the API.

## Heuristic review (Nielsen) and what was changed

| Heuristic | Finding | Action |
|---|---|---|
| Visibility of system status | Upload progress, scan badges ("Pending scan", "Clean", "Quarantined"), "Served by vm-…" footer, recovery-mode and restriction banners | Kept |
| Match with the real world | Plain words ("Recently deleted", "Shared library"); Azure terms explained in hints | Kept |
| User control | Delete asks for confirmation and is recoverable; conflicts offer "Keep both" or "Upload as new version" | Kept |
| Error prevention | Size/type checked before upload; the app refuses restores of unscanned versions with an explanation | Kept |
| Honest data | **Found:** "0/0 healthy" in green with no heartbeats | **Fixed:** neutral "—, no heartbeats recorded yet" |
| Honest data | Cost figures are labelled "estimate"; Azure panels say "not configured" with the setting to set, never sample data | Kept |
| Aesthetic / minimalist | **Found:** on phones, 6 KPI cards stacked one per row (long scroll) | **Fixed:** 2 per row below 640 px |
| Error recovery | **Found:** on phones, stacked toasts covered the file controls | **Fixed:** at most 3 toasts, full width at the bottom on phones |
| Accessibility | System font stack, visible focus rings, `role="status"/"alert"` on toasts, `<dialog>` for modals, labels on icon buttons, reduced-motion support, light/dark themes | Kept. Contrast checked by eye only; no automated axe run (limitation) |

## Responsive layout

- The files table becomes stacked rows below 1100 px and 2 columns below 640 px.
- The sidebar turns into a drawer (menu button) below 900 px.
- The e2e suite asserts that no page scrolls horizontally at any of the three sizes.

## Screenshot checklist

`evidence/screenshots/{desktop,tablet,mobile}-{overview,files,file-security,incidents,quarantine,recovery,infrastructure,monitoring,access,settings}.png`, plus `desktop-preview.png` (file preview) and `desktop-user-files.png` (what a normal user sees).

## Limits of this review

- No testing with real users or with screen readers.
- No automated accessibility audit (axe).
- Screenshots come from the test environment: in-memory storage, no Azure. Azure panels therefore show their "not configured" states. Take the live screenshots listed in [DEMO_GUIDE.md](DEMO_GUIDE.md) during the deployment.
