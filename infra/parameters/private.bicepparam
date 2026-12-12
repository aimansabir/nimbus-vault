// Profile: private
// + private endpoints (blob/table/queue), storage firewall Deny, DOWNLOAD_MODE=proxy. See KNOWN_LIMITATIONS.md first.
// Values that identify people or subscriptions are read from environment
// variables at deployment time (infra/scripts/deploy.ps1 sets them) - nothing
// is hard-coded here.
using '../main.bicep'

param prefix = readEnvironmentVariable('NV_PREFIX', 'nimbus')
param deployerObjectId = readEnvironmentVariable('NV_DEPLOYER_OBJECT_ID')
param adminSshPublicKey = readEnvironmentVariable('NV_SSH_PUBLIC_KEY', '')
param entraClientId = readEnvironmentVariable('NV_ENTRA_CLIENT_ID', '')
param entraAdminObjectIds = readEnvironmentVariable('NV_ENTRA_ADMIN_OBJECT_IDS', '')
param entraClientSecret = readEnvironmentVariable('NV_ENTRA_CLIENT_SECRET', '')
param sentinelAutomationPrincipalId = readEnvironmentVariable('NV_SENTINEL_SP_OBJECT_ID', '')
param vmSize = readEnvironmentVariable('NV_VM_SIZE', 'Standard_B2ats_v2')
param secondaryLocation = readEnvironmentVariable('NV_SECONDARY_LOCATION', 'austriaeast')
param detectionProfile = 'demo'
param malwareScanCapGbPerMonth = 5

param deployHa = true
param deploySecurity = true
param deployDr = true
param deployVms = bool(readEnvironmentVariable('NV_DEPLOY_VMS', 'true'))
param deployPrivate = true
