// Disaster recovery: a secondary storage account in another region and an
// object replication policy uploads -> uploads-replica (asynchronous).
// Requirements (Azure): versioning on both accounts, change feed on the source.
// The destination container becomes READ-ONLY while the policy exists.
// Note: only blobs created/changed AFTER the policy exists are copied unless
// minCreationTime is set (here: copy everything, '1601-01-01T00:00:00Z').
param name string
param location string
param tags object
param sourceAccountName string
param appPrincipalId string
param deployerObjectId string

resource source 'Microsoft.Storage/storageAccounts@2023-05-01' existing = {
  name: sourceAccountName
}

resource dest 'Microsoft.Storage/storageAccounts@2023-05-01' = {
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
    allowCrossTenantReplication: false
    defaultToOAuthAuthentication: true
  }
}

resource destBlobs 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: dest
  name: 'default'
  properties: { isVersioningEnabled: true, deleteRetentionPolicy: { enabled: true, days: 14 } }
}

resource replica 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: destBlobs
  name: 'uploads-replica'
  properties: { publicAccess: 'None' }
}

// 1) destination side (Azure generates the policy and rule IDs)
resource destPolicy 'Microsoft.Storage/storageAccounts/objectReplicationPolicies@2023-05-01' = {
  parent: dest
  name: 'default'
  dependsOn: [replica]
  properties: {
    sourceAccount: source.id
    destinationAccount: dest.id
    rules: [{ sourceContainer: 'uploads', destinationContainer: 'uploads-replica', filters: { minCreationTime: '1601-01-01T00:00:00Z' } }]
  }
}

// 2) source side, re-using the generated IDs. A module is needed: a resource
//    name must be known when the deployment starts, a module parameter need not.
module sourcePolicy 'object-replication-source.bicep' = {
  name: 'object-replication-source'
  params: {
    sourceAccountName: source.name
    destinationAccountId: dest.id
    policyId: destPolicy.properties.policyId
    ruleId: destPolicy.properties.rules[0].ruleId
  }
}

// The app may READ the replica (recovery mode, integrity checks, replica links).
// Storage Blob Delegator is needed to sign user delegation SAS on this account.
resource appRead 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: dest
  name: guid(dest.id, appPrincipalId, 'blob-reader')
  properties: { principalId: appPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1') }
}

resource appDelegator 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: dest
  name: guid(dest.id, appPrincipalId, 'blob-delegator')
  properties: { principalId: appPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'db58b8e5-c6ad-4a2a-8342-4190687cbf4a') }
}

// Deployer: read the replica for the DR drill (npm run dr:drill).
resource deployerRead 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: dest
  name: guid(dest.id, deployerObjectId, 'blob-reader')
  properties: { principalId: deployerObjectId, principalType: 'User', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1') }
}

output name string = dest.name
output blobEndpoint string = dest.properties.primaryEndpoints.blob
output policyId string = sourcePolicy.outputs.policyId
