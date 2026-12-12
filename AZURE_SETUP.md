# Azure setup: Portal steps 1–15

> **Two ways to set up Azure.**
> - **Automated (recommended for the full platform):** Bicep + scripts, see [INFRASTRUCTURE_DEPLOYMENT.md](INFRASTRUCTURE_DEPLOYMENT.md). The `core` profile creates the Task 4 storage account with every setting below.
> - **Manual (Task 4 only):** the Portal steps below, kept from the Task 4 baseline. Use them to understand each setting or to verify Task 4 on its own.
>
> Never send credentials to anyone, including AI assistants. Sign in yourself with `az login`.


This guide uses only the **Azure Portal** (https://portal.azure.com). You do not need the Azure CLI.

- Steps marked **(free)** cost nothing or almost nothing on Azure for Students.
- Steps marked **(optional, may cost)** are clearly labelled. Skip them if you want zero spend.

> Names used below: resource group `rg-cloudproj`, storage account `stcloudproj1234`, container `uploads`, web app `nimbus-vault-<yourname>`. Storage account names must be globally unique, 3–24 characters, lowercase letters and digits only. Pick your own.

## Before you start: Azure for Students limits

- **Credit:** Azure for Students gives **US$100 credit for 12 months, no credit card**. When the credit is used up, resources are disabled. Nothing is charged to you unless you upgrade.
  - Check usage: Portal → **Subscriptions** → *Azure for Students* → **Cost analysis**.
- **Allowed regions:** many student subscriptions have an Azure Policy named *Allowed resource deployment regions*. If a deployment fails with `RequestDisallowedByAzure` or a policy error, choose another region.
  - Check the list: Portal → **Subscriptions** → your subscription → **Policies** → **Assignments** → open the *Allowed locations* / *Allowed resource deployment regions* assignment → **Parameters**.
  - **Use the same allowed region for everything** in this guide.
- **App Service:** the **Free (F1)** plan is available to students. It has limited CPU minutes per day, no custom domain SSL and no "Always On", which is fine for a demo.

---

## 1. Create a resource group (free)

1. Search **Resource groups** → **+ Create**.
2. Subscription: *Azure for Students*. Name: `rg-cloudproj`. Region: an allowed region.
3. **Review + create** → **Create**.

## 2. Create the storage account (free tier usage)

1. Search **Storage accounts** → **+ Create**.
2. **Basics** tab:
   - Resource group: `rg-cloudproj`.
   - Storage account name: e.g. `stcloudproj1234`.
   - Region: same allowed region.
   - Primary service: *Azure Blob Storage or Azure Data Lake Storage Gen 2*.
   - Performance: **Standard**.
   - Redundancy: **Locally-redundant storage (LRS)**, the cheapest option.
3. **Advanced** tab:
   - **Require secure transfer for REST API operations**: ✅ checked.
   - **Allow enabling anonymous access on individual containers**: ❌ **unchecked**.
   - **Enable storage account key access**: ✅ checked. The app needs it with a connection string. Leave unchecked only if you use the managed identity option in step 15.
   - **Minimum TLS version**: **Version 1.2**.
   - Access tier: **Hot**.
4. **Data protection** tab: you can tick versioning and soft delete here, or do it later in step 8.
5. **Review + create** → **Create** → wait → **Go to resource**.

## 3. Confirm anonymous access is disabled

Storage account → **Settings** → **Configuration**:

- **Allow Blob anonymous access**: **Disabled**
- **Secure transfer required**: **Enabled**
- **Minimum TLS version**: **1.2**

Click **Save** if you changed anything. 📸 *Screenshot this page for the report.*

## 4. Create the private container

1. Storage account → **Data storage** → **Containers** → **+ Container**.
2. Name: `uploads`. **Anonymous access level: Private (no anonymous access)**.
3. **Create**. 📸 *Screenshot the container list showing "Private".*

The app also uses a second private container, `nimbus-activity`, for its activity log. You can create it the same way (Private), or the app creates it on first use.

## 5. (Optional) Install Azure Storage Explorer

Storage Explorer is a free desktop tool from Microsoft (https://azure.microsoft.com/products/storage/storage-explorer/). Sign in with your student account to browse the same container. The Portal is enough for this assignment, so you can skip this step.

## 6. Upload sample files through the Portal (assignment step 2)

1. On your PC, in the `blob-app` folder, create the sample files:

   ```powershell
   npm run samples
   ```

   This writes `cloud-photo.png`, `project-brief.pdf`, `notes.txt`, `storage-costs.csv` and `config-sample.json` to `sample-files/`.
2. Portal → **Containers** → `uploads` → **Upload** → select `cloud-photo.png` and `project-brief.pdf` (plus any others) → **Upload**.
3. 📸 *Screenshot the container showing the uploaded blobs.*
4. Click a blob, copy its **URL** and open it in a private browser window. You should see an XML error (`PublicAccessNotPermitted` or `ResourceNotFound`). This proves the container is private. 📸 *Screenshot this.*

## 7. Copy the connection string into the app

1. Storage account → **Security + networking** → **Access keys** → **key1** → **Connection string** → **Show** → copy.
2. In `blob-app`, copy `.env.example` to `.env`, then set:
   - `AZURE_STORAGE_CONNECTION_STRING=<paste>`
   - `CONTAINER_NAME=uploads`
   - `LOCAL_AUTH_USERNAME=<your name>`
   - `LOCAL_AUTH_PASSWORD_HASH=<output of npm run hash-password>`
   - `SESSION_SECRET=<64 random hex chars>`
3. **Never** paste the key into screenshots, Git, chat or the report. If it leaks, rotate key1 in the Portal (Access keys → Rotate key). Note that rotating breaks the old connection string.
4. Check the account. This is read-only and changes nothing:

   ```powershell
   npm run verify:azure
   ```

   You want ✅ for *Connected*, *Container exists* and *Anonymous access blocked*.

## 8. Enable versioning and soft delete (recovery features)

1. Storage account → **Data management** → **Data protection**.
2. Tick **Enable versioning for blobs** and choose *Keep all versions*. The lifecycle policy in step 10 removes old ones.
3. Tick **Enable soft delete for blobs** → retain deleted blobs for **7 days**.
4. Optional: **Enable soft delete for containers** → 7 days. This protects against deleting the whole container.
5. **Save**. 📸 *Screenshot.*

After this, the app's **Upload new version**, **version history/restore** and **Recently deleted** features become active. The app detects soft delete straight away. Versioning counts as "detected" once any blob has a version ID, so upload one file after enabling it. No restart is needed.

## 9. CORS: not needed

Image, PDF, audio and video previews load straight from the SAS URL as `<img>`, `<iframe>` or `<video>`, which does not need CORS. Text previews go through the app's backend (`/api/files/<name>/text`). Leave **Resource sharing (CORS)** empty. An empty CORS list is the safer default.

## 10. Lifecycle management policy (cost control)

1. Storage account → **Data management** → **Lifecycle management** → **Code view**.
2. Replace the contents with `azure/lifecycle-policy.json` from this project → **Save**.

What it does:

| Rule | Action | Why |
|---|---|---|
| Current files not modified for 30 days | Move to **Cool** | Cool storage costs less per GB. 30 days is also Cool's minimum period, so there is no early-deletion fee if the file stays. |
| Previous **versions** older than 30 days | Move to Cool | Old versions are rarely read. |
| Previous **versions** older than 90 days | **Delete** | Stops version history growing forever. **Current files are never deleted by this policy.** |

Lifecycle rules run about once a day, and the first run can take up to 24–48 hours. Remove the version-delete action if your module requires keeping all versions.

## 11. Monitoring

- **Storage metrics (free):** Storage account → **Monitoring** → **Insights** / **Metrics** → metric *Transactions*, split by *API name*. 📸 *Screenshot after a demo.*
- **Application Insights (optional, may cost; a free monthly data allowance covers a demo):**
  1. Search **Application Insights** → **+ Create** → resource group `rg-cloudproj`, same region, workspace-based (it creates a Log Analytics workspace).
  2. **Overview** → copy **Connection String** → set `APPLICATIONINSIGHTS_CONNECTION_STRING` in `.env` or the App Service settings.
  3. Events appear under **Logs** → `customEvents | order by timestamp desc` (allow a few minutes).
- **Azure Monitor card in the dashboard (optional, needs step 15):**
  1. Set `AZURE_STORAGE_RESOURCE_ID`. Find it under Storage account → **Overview** → **JSON View** → *Resource ID*.
  2. Give the web app's managed identity the **Monitoring Reader** role on the storage account.
- **Diagnostic settings (optional, may cost):** Storage account → **Monitoring** → **Diagnostic settings** → *blob* → send `StorageRead`, `StorageWrite` and `StorageDelete` to the Log Analytics workspace. Skip this to avoid log ingestion charges.

## 12. Create the App Service (free F1)

1. Search **App Services** → **+ Create** → **Web App**.
2. Resource group `rg-cloudproj`. Name `nimbus-vault-<yourname>`.
3. **Publish**: Code. **Runtime stack**: **Node 22 LTS**. **OS**: Linux. **Region**: an allowed region.
4. **Pricing plan**: create a new plan → **Free F1**.
   - B1 is a paid plan. Choose it only if you accept the cost against your credit.
5. **Review + create** → **Create**.

## 13. Configure the web app

1. **Settings** → **Environment variables** → **App settings** → add:

   | Name | Value |
   |---|---|
   | `NODE_ENV` | `production` |
   | `AZURE_STORAGE_CONNECTION_STRING` | from step 7 (or use step 15 instead) |
   | `CONTAINER_NAME` | `uploads` |
   | `SESSION_SECRET` | 64 random hex characters |
   | `AUTH_MODE` | `easyauth` (step 14) or `local` |
   | `LOCAL_AUTH_USERNAME` / `LOCAL_AUTH_PASSWORD_HASH` | only for `local` |
   | `SCM_DO_BUILD_DURING_DEPLOYMENT` | `true` (runs `npm install` on deploy) |
   | `APPLICATIONINSIGHTS_CONNECTION_STRING` | optional |

   → **Apply**.
2. **Settings** → **Configuration** → **General settings**:
   - **HTTPS Only**: On.
   - **Minimum TLS**: 1.2.
   - **FTP state**: Disabled.
   - Startup command: leave empty. App Service runs `npm start`.
3. **Monitoring** → **Health check** → enable, path `/healthz`. This may not be available on F1; skip it if so.

## 14. Sign-in with Microsoft Entra ID (Easy Auth, recommended)

1. Web app → **Settings** → **Authentication** → **Add identity provider** → **Microsoft**.
2. **Workforce configuration (current tenant)**, then *Create new app registration*.
   - Supported account types: *Current tenant – single tenant*.
3. **Restrict access**: *Require authentication*. **Unauthenticated requests**: *HTTP 302 Found redirect*.
4. **Add**. App Service now sets `WEBSITE_AUTH_ENABLED=True` itself.
5. Set `AUTH_MODE=easyauth`. Optionally set `AUTH_ALLOWED_USERS=you@university.edu,teacher@university.edu`.

The app refuses to start in `easyauth` mode if Authentication is not actually on. This prevents an accidental open site.

> We have not verified Easy Auth on F1 ourselves. Microsoft's documentation describes it as a built-in App Service feature. If it is unavailable on your plan, use `AUTH_MODE=local`.

## 15. Deploy, and optionally go keyless with managed identity

**Deploy (pick one):**

- **VS Code:**
  1. Install the *Azure App Service* extension and sign in.
  2. Right-click the `blob-app` folder → *Deploy to Web App…* → choose your app.
  3. Do **not** deploy `.env`. Settings come from step 13. The extension respects `.gitignore` only if configured, so check that `.env` is not included, or delete the local `.env` copy before deploying.
- **Azure CLI** (if you install it):
  1. Zip the folder without `node_modules`, `.env` and `.azurite`.
  2. Run: `az webapp deploy --resource-group rg-cloudproj --name nimbus-vault-<yourname> --src-path app.zip --type zip`

Open `https://nimbus-vault-<yourname>.azurewebsites.net` and sign in. Check **Log stream** for the JSON log line `connected to Azure Blob Storage`.

**Optional: managed identity (no account key anywhere):**

1. Web app → **Settings** → **Identity** → **System assigned** → **On** → **Save**.
2. Storage account → **Access control (IAM)** → **Add role assignment** → **Storage Blob Data Contributor** → Members: *Managed identity* → your web app → **Review + assign**.
   - For the dashboard metrics card, also assign **Monitoring Reader**.
3. In App settings, **remove** `AZURE_STORAGE_CONNECTION_STRING` and add `AZURE_STORAGE_ACCOUNT_URL=https://stcloudproj1234.blob.core.windows.net`.
4. Restart. The dashboard shows *Microsoft Entra ID (user delegation SAS)*.
5. Optionally, disable **Allow storage account key access** in the storage account's Configuration once everything works.

Role assignments can take a few minutes to take effect.

---

## After setup: verify on real Azure

Run these locally against the real account (`.env` pointing at Azure):

```powershell
npm run verify:azure
```
```powershell
$env:LIVE_AZURE_TESTS="1"; npm run test:live
```

The live tests only create and delete their own blobs under `nimbus-livetest/`. With versioning or soft delete on, those test blobs stay as old versions until retention or the lifecycle policy removes them. They are a few KB.

## Cleaning up after grading (destructive; only when you decide)

Deleting the resource group `rg-cloudproj` removes everything in this guide. This is permanent apart from soft-deleted data, so do it only when you no longer need the project.
