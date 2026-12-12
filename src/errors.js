// Turns low-level Azure SDK / network errors into short, safe messages.
// Raw Azure error text (which can contain request IDs, URLs and internals)
// is only written to the server log, never sent to the browser.
"use strict";

class AppError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const NETWORK_CODES = new Set(["ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "REQUEST_SEND_ERROR", "UND_ERR_CONNECT_TIMEOUT"]);

function fromAzureError(err) {
  if (err instanceof AppError) return err;
  const code = err && (err.details?.errorCode || err.code);
  const status = err && err.statusCode;

  if (err && err.name === "AbortError") return new AppError(400, "ABORTED", "The operation was cancelled.");
  if (code === "BlobNotFound" || (status === 404 && code !== "ContainerNotFound"))
    return new AppError(404, "FILE_NOT_FOUND", "File not found.");
  if (code === "ContainerNotFound")
    return new AppError(503, "CONTAINER_NOT_FOUND", "The storage container does not exist. Create it in the Azure Portal (private access level).");
  if (code === "BlobAlreadyExists")
    return new AppError(409, "FILE_EXISTS", "A file with this name already exists.");
  if (code === "ConditionNotMet" || status === 412)
    return new AppError(409, "FILE_CHANGED", "The file was changed by someone else. Refresh and try again.");
  if (code === "BlobArchived" || code === "BlobBeingRehydrated")
    return new AppError(409, "FILE_ARCHIVED", "This file is in the Archive tier and must be rehydrated first.");
  if (["AuthenticationFailed", "AuthorizationFailure", "AuthorizationPermissionMismatch", "InvalidAuthenticationInfo"].includes(code) || status === 403)
    return new AppError(502, "STORAGE_AUTH", "Azure Storage rejected the app's credentials. Check the connection string or managed identity role assignment.");
  if (code === "CredentialUnavailableError" || err?.name === "CredentialUnavailableError" || err?.name === "AuthenticationError")
    return new AppError(502, "STORAGE_AUTH", "No Azure identity is available to access storage (managed identity / Azure CLI login).");
  if (NETWORK_CODES.has(code) || NETWORK_CODES.has(err?.cause?.code))
    return new AppError(503, "STORAGE_UNAVAILABLE", "Azure Storage is unreachable right now. Try again shortly.");
  if (status === 429 || code === "ServerBusy")
    return new AppError(503, "STORAGE_BUSY", "Azure Storage is busy. Try again shortly.");
  return new AppError(502, "STORAGE_ERROR", "Azure Storage could not complete the request.");
}

module.exports = { AppError, fromAzureError };
