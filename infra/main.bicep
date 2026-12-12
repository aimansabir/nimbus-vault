// Nimbus Vault - infrastructure entry point (resource-group scope).
//
// Profiles are switched on with booleans so optional (paid) services can be
// left out. See INFRASTRUCTURE_DEPLOYMENT.md and infra/parameters/*.bicepparam.
//   core      storage account (Task 4) + identity + Key Vault + monitoring basics
//   ha        + VNet, 2 Linux VMs, Standard Load Balancer, NAT-free outbound rule
//   security  + Log Analytics/Sentinel, Defender for Storage, Event Grid topic,
//               Functions, Logic Apps playbook (event subscriptions: step 2)
//   dr        + secondary storage account in another region + object replication
//   private   + private endpoints/DNS; storage firewall denies public networks
//
// No subscription IDs, tenant IDs or secrets are hard-coded: tenant() and
// subscription() are read at deployment time; secrets are secure parameters.
targetScope = 'resourceGroup'

@description('Short name used in every resource name (3-8 lowercase letters/digits).')
@minLength(3)
@maxLength(8)
param prefix string = 'nimbus'

param location string = resourceGroup().location

@description('Region for the disaster-recovery copy (object replication).')
param secondaryLocation string = 'austriaeast'

param deployHa bool = false
param deploySecurity bool = false
param deployDr bool = false
param deployPrivate bool = false

@description('Create/update the two VMs. deploy.ps1 sets false once they exist: a VM\'s customData cannot change after creation, so later configuration is pushed with Run Command instead.')
param deployVms bool = true

@description('Entra object ID of the person deploying (gets Key Vault Secrets Officer to manage secrets). Not a secret.')
param deployerObjectId string

@description('Smallest burstable size by default. Check availability with: az vm list-skus -l <region> --size Standard_B -o table')
param vmSize string = 'Standard_B2ats_v2'

@description('Place VM1/VM2 in availability zones 1 and 2 (if the region has zones). Otherwise an availability set is used.')
param useAvailabilityZones bool = true

param adminUsername string = 'nimbusadmin'

@description('SSH public key for emergency access through Azure Run Command / Bastion. No public SSH port is opened.')
param adminSshPublicKey string

@description('Microsoft Entra app registration used for user sign-in (AUTH_MODE=entra). Leave empty to use local sign-in.')
param entraClientId string = ''

@description('Entra object IDs that become Nimbus Vault administrators on first sign-in (comma-separated).')
param entraAdminObjectIds string = ''

@secure()
@description('Client secret of the Entra app registration (stored in Key Vault, never in app settings).')
param entraClientSecret string = ''

@description('Optional public DNS host name of the load balancer (for the Entra redirect URI). Empty = use the IP.')
param publicHostName string = ''

@description('Defender malware scanning monthly cap per storage account (GB). Scanning is charged per GB scanned.')
param malwareScanCapGbPerMonth int = 5

@allowed(['demo', 'realistic'])
@description('Sentinel rule thresholds: demo = easy to trigger in a presentation; realistic = production-like.')
param detectionProfile string = 'demo'

@description('Object ID of the "Azure Security Insights" service principal (lets Sentinel run the playbook). Empty = grant it in the Portal.')
param sentinelAutomationPrincipalId string = ''

param tags object = {
  project: 'nimbus-vault'
  course: 'cloud-computing'
  environment: 'student'
}

var suffix = uniqueString(resourceGroup().id)
var names = {
  storage: toLower('st${prefix}${take(suffix, 10)}')
  storageDr: toLower('st${prefix}dr${take(suffix, 8)}')
  keyVault: 'kv-${prefix}-${take(suffix, 8)}'
  appIdentity: 'id-${prefix}-app'
  funcIdentity: 'id-${prefix}-func'
  playbookIdentity: 'id-${prefix}-soar'
}

module identities 'modules/identities.bicep' = {
  name: 'identities'
  params: { location: location, names: names, deploySecurity: deploySecurity, tags: tags }
}

module network 'modules/network.bicep' = if (deployHa || deployPrivate) {
  name: 'network'
  params: { prefix: prefix, location: location, tags: tags }
}

module storage 'modules/storage.bicep' = {
  name: 'storage'
  params: {
    name: names.storage
    location: location
    tags: tags
    appPrincipalId: identities.outputs.appPrincipalId
    deployerObjectId: deployerObjectId
    funcPrincipalId: deploySecurity ? identities.outputs.funcPrincipalId : ''
    playbookPrincipalId: deploySecurity ? identities.outputs.playbookPrincipalId : ''
    enableChangeFeed: deployDr
    denyPublicNetwork: deployPrivate
  }
}

module monitoring 'modules/monitoring.bicep' = {
  name: 'monitoring'
  params: {
    prefix: prefix
    location: location
    tags: tags
    storageAccountName: storage.outputs.name
    appPrincipalId: identities.outputs.appPrincipalId
    funcPrincipalId: deploySecurity ? identities.outputs.funcPrincipalId : ''
    deploySecurity: deploySecurity
  }
}

module keyVault 'modules/key-vault.bicep' = {
  name: 'key-vault'
  params: {
    name: names.keyVault
    location: location
    tags: tags
    appPrincipalId: identities.outputs.appPrincipalId
    deployerObjectId: deployerObjectId
    entraClientSecret: entraClientSecret
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
  }
}

module recovery 'modules/recovery.bicep' = if (deployDr) {
  name: 'recovery'
  params: {
    name: names.storageDr
    location: secondaryLocation
    tags: tags
    sourceAccountName: storage.outputs.name
    appPrincipalId: identities.outputs.appPrincipalId
    deployerObjectId: deployerObjectId
  }
}

module defender 'modules/defender.bicep' = if (deploySecurity) {
  name: 'defender'
  params: {
    prefix: prefix
    location: location
    tags: tags
    storageAccountName: storage.outputs.name
    capGbPerMonth: malwareScanCapGbPerMonth
  }
}

module functions 'modules/functions.bicep' = if (deploySecurity) {
  name: 'functions'
  params: {
    prefix: prefix
    location: location
    tags: tags
    suffix: take(suffix, 8)
    funcIdentityId: identities.outputs.funcIdentityId
    funcClientId: identities.outputs.funcClientId
    funcPrincipalId: identities.outputs.funcPrincipalId
    appStorageAccountName: storage.outputs.name
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    scanTopicId: deploySecurity ? defender.outputs.topicId : ''
    logsIngestionEndpoint: monitoring.outputs.logsIngestionEndpoint
    logsDcrImmutableId: monitoring.outputs.dcrImmutableId
  }
}

module sentinel 'modules/sentinel.bicep' = if (deploySecurity) {
  name: 'sentinel'
  params: {
    workspaceName: monitoring.outputs.workspaceName
    appPrincipalId: identities.outputs.appPrincipalId
    detectionProfile: detectionProfile
  }
}

module playbook 'modules/logic-apps.bicep' = if (deploySecurity) {
  name: 'logic-apps'
  params: {
    prefix: prefix
    location: location
    tags: tags
    playbookIdentityId: identities.outputs.playbookIdentityId
    playbookPrincipalId: identities.outputs.playbookPrincipalId
    workspaceName: monitoring.outputs.workspaceName
    storageAccountName: storage.outputs.name
    queueName: storage.outputs.soarQueueName
    sentinelRuleIds: deploySecurity ? sentinel.outputs.ruleIds : []
    sentinelAutomationPrincipalId: sentinelAutomationPrincipalId
  }
}

module privateEndpoints 'modules/private-endpoints.bicep' = if (deployPrivate) {
  name: 'private-endpoints'
  params: {
    prefix: prefix
    location: location
    tags: tags
    storageAccountId: storage.outputs.id
    vnetId: network.outputs.vnetId
    subnetId: network.outputs.privateEndpointSubnetId
  }
}

var appSettings = {
  NODE_ENV: 'production'
  DEPLOYMENT_PROFILE: deployPrivate ? 'private' : deploySecurity ? 'security' : deployHa ? 'ha' : 'core'
  AZURE_STORAGE_ACCOUNT_URL: storage.outputs.blobEndpoint
  AZURE_CLIENT_ID: identities.outputs.appClientId
  CONTAINER_NAME: 'uploads'
  ACTIVITY_CONTAINER: 'nimbus-activity'
  STATE_STORE: 'table'
  KEY_VAULT_URL: keyVault.outputs.uri
  AUTH_MODE: empty(entraClientId) ? 'local' : 'entra'
  // Local sign-in on the VMs: the password HASH comes from Key Vault secret
  // nv-admin-password-hash (infra/scripts/set-admin-password.ps1). Its own
  // username so it can never collide with a developer account.
  LOCAL_AUTH_USERNAME: 'nvadmin'
  ENTRA_TENANT_ID: tenant().tenantId
  ENTRA_CLIENT_ID: entraClientId
  ENTRA_ADMIN_OBJECT_IDS: entraAdminObjectIds
  SCAN_MODE: deploySecurity ? 'defender' : 'off'
  PROCESSING_MODE: deploySecurity ? 'function' : 'inline'
  DOWNLOAD_MODE: deployPrivate ? 'proxy' : 'sas'
  SOAR_QUEUE: deploySecurity ? storage.outputs.soarQueueName : ''
  LOGS_INGESTION_ENDPOINT: deploySecurity ? monitoring.outputs.logsIngestionEndpoint : ''
  LOGS_DCR_IMMUTABLE_ID: deploySecurity ? monitoring.outputs.dcrImmutableId : ''
  SENTINEL_WORKSPACE_ID: deploySecurity ? monitoring.outputs.workspaceId : ''
  AZURE_STORAGE_RESOURCE_ID: storage.outputs.id
  SECONDARY_ACCOUNT_URL: deployDr ? recovery.outputs.blobEndpoint : ''
  SECONDARY_CONTAINER: 'uploads-replica'
}

// Settings each VM writes to /etc/nimbus-vault/app.env (plus INSTANCE_NAME).
// No secrets: those come from Key Vault at startup.
var vmNameList = ['vm-${prefix}-1', 'vm-${prefix}-2']
var appHost = deployHa ? (empty(publicHostName) ? lb.outputs.fqdn : publicHostName) : ''
var vmSettings = deployHa ? union(appSettings, {
  TRUST_PROXY: '1'
  LB_RESOURCE_ID: lb.outputs.id
  VM_RESOURCE_IDS: join(map(vmNameList, n => resourceId('Microsoft.Compute/virtualMachines', n)), ',')
  LB_BACKEND_NAMES: '10.20.1.10=${vmNameList[0]},10.20.1.11=${vmNameList[1]}'
  ENTRA_REDIRECT_URI: 'https://${appHost}/auth/callback'
}) : {}

module ha 'modules/virtual-machines.bicep' = if (deployHa && deployVms) {
  name: 'virtual-machines'
  params: {
    prefix: prefix
    location: location
    tags: tags
    vmSize: vmSize
    useAvailabilityZones: useAvailabilityZones
    adminUsername: adminUsername
    adminSshPublicKey: adminSshPublicKey
    subnetId: network.outputs.appSubnetId
    backendPoolId: lb.outputs.backendPoolId
    appIdentityId: identities.outputs.appIdentityId
    appClientId: identities.outputs.appClientId
    appPrincipalId: identities.outputs.appPrincipalId
    appSettings: appSettings
    loadBalancerId: lb.outputs.id
    publicHostName: empty(publicHostName) ? lb.outputs.fqdn : publicHostName
    storageAccountName: storage.outputs.name
    keyVaultName: keyVault.outputs.name
  }
}

module lb 'modules/load-balancer.bicep' = if (deployHa) {
  name: 'load-balancer'
  params: { prefix: prefix, location: location, tags: tags, zoneRedundant: useAvailabilityZones, dnsLabel: '${prefix}-${take(suffix, 8)}' }
}

output storageAccountName string = storage.outputs.name
output keyVaultName string = keyVault.outputs.name
output appIdentityClientId string = identities.outputs.appClientId
output publicIp string = deployHa ? lb.outputs.publicIp : ''
output fqdn string = deployHa ? lb.outputs.fqdn : ''
output appUrl string = deployHa ? 'https://${empty(publicHostName) ? lb.outputs.fqdn : publicHostName}' : ''
output entraRedirectUri string = deployHa ? 'https://${empty(publicHostName) ? lb.outputs.fqdn : publicHostName}/auth/callback' : ''
output loadBalancerId string = deployHa ? lb.outputs.id : ''
output vmNames array = deployHa ? vmNameList : []
output vmSettings object = vmSettings
output functionAppName string = deploySecurity ? functions.outputs.name : ''
output scanTopicId string = deploySecurity ? defender.outputs.topicId : ''
output workspaceId string = monitoring.outputs.workspaceId
output secondaryStorageAccountName string = deployDr ? recovery.outputs.name : ''
