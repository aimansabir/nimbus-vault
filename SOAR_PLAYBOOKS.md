# SOAR playbooks

**Status:** playbook definition and app-side worker implemented. Message format tested against the app's parser (mock). **Not live-tested.**

## Flow

```mermaid
sequenceDiagram
  participant S as Sentinel
  participant L as Logic App (managed identity)
  participant Q as Queue soar-actions
  participant A as App (VM1 + VM2)
  participant T as nvusers table
  participant Ad as Admin
  S->>L: incident created (automation rule)
  L->>S: get Account entities
  loop each account
    L->>Q: {v:1, action:"restrict", user, incident, rule, severity}
    alt severity High
      L->>Q: {v:1, action:"suspend", …}
    end
  end
  L->>S: incident comment (what was queued)
  A->>Q: poll (every few seconds, both VMs)
  A->>T: restrict → applied automatically (ETag-safe)
  A->>A: suspend → status "awaiting-approval"
  Ad->>A: Approve / Reject (Security Incidents page)
  A->>T: suspend user; sessions stop on all VMs within ~3 s
```

## Actions

| Action | Who decides | Effect | Undo |
|---|---|---|---|
| `restrict` | Automatic | No new links, no uploads, no deletes; can still read own files | Admin: "Restore access" |
| `suspend` | **Admin approval required** | No permissions, sessions end | Admin: "Restore access" |
| `notify` | Automatic | Recorded only | — |
| *(IP rules)* | — | Incident comment only. **No IP or network blocks** | — |
| *(key misuse)* | — | Incident comment only. **No automatic key rotation** | — |

## Safety properties

- **No unauthenticated endpoint.** The playbook authenticates to Storage with its managed identity, which holds *Storage Queue Data Message Sender* on one queue. The app needs no inbound webhook. Someone who could forge an HTTP request still cannot suspend anyone.
- **Validated input.** Messages must be JSON (plain or base64) with `v:1`, a known action, and a user ID matching `^(local|entra|easyauth):…`. Malformed messages are logged and dropped (`src/security/soar.js`, `parseSoarMessage`).
- **Idempotent.** Actions are keyed by queue message ID, so redelivery does not repeat an action. A message is dropped after 5 failed dequeues.
- **Admins are protected.** Automatic restriction of an admin is recorded as `skipped-protected` for manual review.
- **Shared state.** Both VMs poll the same queue; the action is written once (ETag) and seen by both.
- **SAS links outlive a suspension** for up to 15 minutes ([SECURITY.md](SECURITY.md#automated-response-soar-safety-rules)).

## Files

| File | Purpose |
|---|---|
| `sentinel/playbooks/respond-to-incident.json` | Logic App workflow definition (no environment values in it) |
| `infra/modules/logic-apps.bicep` | Workflow, Sentinel API connection (managed identity), roles, automation rule |
| `src/security/soar.js` | Queue worker, approval logic, restore access |
| `src/routes/security.js` | `/api/security/actions`, `…/decision`, `…/users/:key/restore-access` (admin, CSRF) |

## Demo

1. Sign in as a test **user** in one browser and as an **admin** in another.
2. As the user, delete 8 test files within 10 minutes (demo threshold).
3. Within about 5–10 minutes: a Sentinel incident appears, the user is **restricted** (banner in their browser), and a suspension request waits on **Security Incidents**.
4. As admin, approve the suspension; the user's next request is refused.
5. **Restore access**; recover the deleted files in **Recovery Center**.
