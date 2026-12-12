# Live Azure test suite – 2026-12-11

Command: `$env:LIVE_AZURE_TESTS="1"; npm run test:live` · account stnimbusza72kel7m7 (East Asia, core profile) · auth: Azure CLI sign-in (Entra ID, no account key)

```
  ✔ connects and the container exists (146.7508ms)
  ✔ upload a dedicated test blob (307.8042ms)
  ✔ anonymous access is denied (container list and blob read) (1620.8417ms)
  ✔ SAS: read works, correct filename header, HTTPS only (600.8198ms)
  ✔ integrity: 1 MB random binary round-trip – SHA-256 identical (SAS and SDK download) (10157.7933ms)
  ✔ SAS: write and delete are refused (read-only) (723.1814ms)
  ✔ SAS: expired tokens are refused (8746.4625ms)
  ✔ duplicate names are refused atomically (301.6196ms)
  ✔ blob versioning: new version, version SAS, restore (11340.4007ms)
  ✔ delete and recover (versioning or soft delete) (2016.8165ms)
  ✔ report detected protection settings (0.2301ms)
✔ live Azure Blob Storage (38250.5903ms)
ℹ versioning=true softDelete={"enabled":true,"days":14} sku=Standard_LRS kind=StorageV2
ℹ tests 12
ℹ pass 12
ℹ fail 0
```
