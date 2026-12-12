// Event handlers for the Azure Functions app. They contain no Azure Functions
// specifics, so the mock test suite can call them directly with real services
// built on the in-memory store and fake storage.
//
//   onScanResult  – Defender "MalwareScanningResult" event → scanProcessor
//                   (clean → uploads, malicious → quarantine, idempotent)
//   onBlobCreated – BlobCreated in "uploads" → processor (SHA-256, metadata,
//                   duplicates, classification); only for verified-clean blobs
//
// Throwing an error makes Event Grid retry with back-off and, after the retry
// policy is used up, dead-letter the event (infra/event-grid.bicep).
"use strict";

function blobPathFromSubject(subject, container) {
  // "/blobServices/default/containers/uploads/blobs/users/ab12/report.pdf"
  const prefix = `/blobServices/default/containers/${container}/blobs/`;
  if (typeof subject !== "string" || !subject.startsWith(prefix)) return null;
  const path = subject.slice(prefix.length);
  return path && !path.includes("..") ? path : null;
}

function createHandlers({ services, logger = console }) {
  const { scan, processor, config } = services;

  async function onScanResult(event, context = {}) {
    if (!scan) return { outcome: "ignored", reason: "scanning-disabled" };
    const correlationId = event?.id || context.invocationId || "";
    const result = await scan.processScanEvent(event);
    logger.info?.("scan event handled", { correlationId, outcome: result.outcome, reason: result.reason });
    return result;
  }

  async function onBlobCreated(event, context = {}) {
    if (!processor) return { outcome: "ignored", reason: "processing-disabled" };
    if (event?.eventType !== "Microsoft.Storage.BlobCreated") return { outcome: "ignored", reason: "wrong-event-type" };
    const path = blobPathFromSubject(event.subject, config.storage.containerName);
    if (!path) return { outcome: "ignored", reason: "other-container" };
    const correlationId = event.id || context.invocationId || "";
    try {
      const result = await processor.processFile(path, { correlationId });
      logger.info?.("blob processed", { correlationId, outcome: result.outcome });
      return result;
    } catch (err) {
      if (err.code === "FILE_NOT_FOUND" || err.statusCode === 404) {
        return { outcome: "ignored", reason: "blob-gone" }; // deleted meanwhile: retrying cannot help
      }
      throw err;
    }
  }

  return { onScanResult, onBlobCreated };
}

module.exports = { createHandlers, blobPathFromSubject };
