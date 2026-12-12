// Primary storage account: files (Blob), shared state (Table), SOAR queue.
//   * private containers only, HTTPS + TLS 1.2, no anonymous access
//   * versioning + soft delete (14 days) + container soft delete
//   * change feed (required on the SOURCE of object replication, DR profile)
//   * lifecycle rules from azure/lifecycle-policy.json
//   * Shared Key stays ENABLED until Entra-only access is verified; then set
//     allowSharedKeyAccess=false (rollback: set it back to true) - SECURITY.md
param name string
param location string
param tags object
param appPrincipalId string
@description('The person running the deployment: may upload the app package to the deploy container only.')
param deployerObjectId string
param grantDeployerDataAccess bool = true
param funcPrincipalId string = ''
param playbookPrincipalId string = ''
param enableChangeFeed bool = false
param denyPublicNetwork bool = false
param allowSharedKeyAccess bool = true

var roles = {
  blobContributor: 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
  tableContributor: '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3'
  queueProcessor: '8a0f0c08-91a1-4084-bc3d-661d67233fed'
  queueSender: 'c6a89b2d-59bc-44d0-9896-0f6e12d7b80a'
  monitoringReader: '43d0d8ad-25c7-4714-9337-8ba259a9fe05'
}

resource sa 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: name
  location: location
  tags: tags
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: {
    accessTier: 'Hot'
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
    allowSharedKeyAccess: allowSharedKeyAccess
    defaultToOAuthAuthentication: true
    allowCrossTenantReplication: false
    publicNetworkAccess: 'Enabled'
    networkAcls: denyPublicNetwork
      ? { defaultAction: 'Deny', bypass: 'AzureServices', ipRules: [], virtualNetworkRules: [] }
      : { defaultAction: 'Allow', bypass: 'AzureServices' }
  }
}

resource blobs 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: sa
  name: 'default'
  properties: {
    isVersioningEnabled: true
    deleteRetentionPolicy: { enabled: true, days: 14 }
    containerDeleteRetentionPolicy: { enabled: true, days: 7 }
    changeFeed: { enabled: enableChangeFeed }
  }
}

resource containers 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = [for c in ['uploads', 'incoming', 'quarantine', 'nimbus-activity', 'deploy', 'eventgrid-deadletter']: {
  parent: blobs
  name: c
  properties: { publicAccess: 'None' }
}]

resource queues 'Microsoft.Storage/storageAccounts/queueServices@2023-05-01' = {
  parent: sa
  name: 'default'
}

resource soarQueue 'Microsoft.Storage/storageAccounts/queueServices/queues@2023-05-01' = {
  parent: queues
  name: 'soar-actions'
}

resource tables 'Microsoft.Storage/storageAccounts/tableServices@2023-05-01' = {
  parent: sa
  name: 'default'
}

resource lifecycle 'Microsoft.Storage/storageAccounts/managementPolicies@2023-05-01' = {
  parent: sa
  name: 'default'
  properties: { policy: loadJsonContent('../../azure/lifecycle-policy.json') }
}

// ---------- least-privilege role assignments ----------
// Web app (both VMs): read/write blobs (incl. user delegation SAS), shared state
// tables, receive SOAR queue messages, read storage metrics.
resource appRoles 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for r in ['blobContributor', 'tableContributor', 'queueProcessor', 'monitoringReader']: {
  scope: sa
  name: guid(sa.id, appPrincipalId, roles[r])
  properties: { principalId: appPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles[r]) }
}]

// Functions (malware pipeline + processing): blobs and state tables.
resource funcRoles 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for r in (empty(funcPrincipalId) ? [] : ['blobContributor', 'tableContributor']): {
  scope: sa
  name: guid(sa.id, funcPrincipalId, roles[r])
  properties: { principalId: funcPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles[r]) }
}]

// Deployer (you): run the app/live tests/DR drill from your PC with `az login`
// and upload the VM package. Set grantDeployerDataAccess=false after the
// project if you want no personal data access.
resource deployerRoles 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for r in (grantDeployerDataAccess ? ['blobContributor', 'tableContributor', 'queueProcessor'] : []): {
  scope: sa
  name: guid(sa.id, deployerObjectId, roles[r])
  properties: { principalId: deployerObjectId, principalType: 'User', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles[r]) }
}]

// SOAR playbook: may only ADD messages to the one SOAR queue.
resource playbookRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(playbookPrincipalId)) {
  scope: soarQueue
  name: guid(soarQueue.id, playbookPrincipalId, roles.queueSender)
  properties: { principalId: playbookPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.queueSender) }
}

output id string = sa.id
output name string = sa.name
output blobEndpoint string = sa.properties.primaryEndpoints.blob
output soarQueueName string = soarQueue.name
