# Serverless processing (Azure Functions)

**Status:** handlers **mock tested** (`test/mock/functions-worker.test.js`, 7 tests). Function app infrastructure written. **Not deployed / not live-tested.**

## Functions

| Function | Trigger | Does |
|---|---|---|
| `onScanResult` | Event Grid: Defender `MalwareScanningResult` (custom topic) | Release clean files to `uploads`, quarantine malicious ones (the same `scanProcessor` code the tests cover) |
| `onBlobCreated` | Event Grid: `BlobCreated` in `uploads` (system topic, `SetBlobMetadata` excluded) | For files **verified clean** only: SHA-256, format detection (magic numbers), image dimensions, PDF info, text stats, classification, **duplicate detection** by hash |

The web app shows the results in file details (`processing.status`, `sha256`, duplicates).

## Reliability

| Requirement | Implementation |
|---|---|
| Runs only after the scan finds a file clean | `processFile` refuses blobs without `nvscan=clean` when scanning is on (`skipped: not-verified-clean`) |
| Idempotent | Result keyed by blob path + **blob ETag** (`blobEtag`); a repeat event returns `already-done`. (A bug that stored this in the reserved `etag` field was found and fixed by these tests) |
| Retries | An error is re-thrown, so Event Grid retries with back-off (30 attempts / 24 h) |
| Dead-lettering | After retries, events go to container `eventgrid-deadletter` (`infra/event-grid.bicep`) |
| Correlation IDs | The Event Grid event ID is stored with each result and written to logs |
| No useless retries | A blob deleted in the meantime returns `ignored: blob-gone` instead of retrying for 24 h |
| Shared code | `scripts/build-functions.js` copies `src/` into `functions/app-src`; the functions run exactly the tested code |
| Least privilege | Own identity: Blob + Table data roles on the app account; host storage without keys (`allowSharedKeyAccess=false`) |

Profiles without Functions: `PROCESSING_MODE=inline` processes on the VM right after release (the `core`/`ha` profiles).

## Local run (optional)

Needs Azure Functions Core Tools:

```powershell
npm run build:functions
```

Then `cd functions`, `npm install` and `func start`, with `local.settings.json` pointing at Azurite. The mock tests cover the handlers without the Functions runtime.
