// Azure Functions (Flex Consumption, Node.js 22) for the event-driven parts:
//   onScanResult  - Defender scan result -> release / quarantine (functions/)
//   onBlobCreated - clean file in uploads -> SHA-256, metadata, duplicates
// The host uses its OWN small storage account through the managed identity
// (no connection strings). Event Grid subscriptions are created AFTER the code
// is published (infra/event-grid.bicep), because Event Grid validates the
// function endpoint when the subscription is created.
param prefix string
param location string
param tags object
param suffix string
param funcIdentityId string
param funcClientId string
param funcPrincipalId string
param appStorageAccountName string
param appInsightsConnectionString string
param scanTopicId string
param logsIngestionEndpoint string
param logsDcrImmutableId string

resource hostStorage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: toLower('st${take(prefix, 6)}fn${suffix}')
  location: location
  tags: tags
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: { minimumTlsVersion: 'TLS1_2', allowBlobPublicAccess: false, allowSharedKeyAccess: false, defaultToOAuthAuthentication: true }
}

resource hostBlobs 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: hostStorage
  name: 'default'
}

resource packages 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: hostBlobs
  name: 'app-package'
}

// Host storage: blob owner (leases, package), queue + table contributor (triggers state).
resource hostRoles 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for role in ['b7e6dc6d-f1e8-4753-8033-0f276bb0955b', '974c5e8b-45b9-4653-ba55-5f855dd0fb88', '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3']: {
  scope: hostStorage
  name: guid(hostStorage.id, funcPrincipalId, role)
  properties: { principalId: funcPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', role) }
}]

resource plan 'Microsoft.Web/serverfarms@2024-04-01' = {
  name: 'plan-${prefix}-func'
  location: location
  tags: tags
  kind: 'functionapp'
  sku: { name: 'FC1', tier: 'FlexConsumption' }
  properties: { reserved: true }
}

resource app 'Microsoft.Web/sites@2024-04-01' = {
  name: 'func-${prefix}-${suffix}'
  location: location
  tags: tags
  kind: 'functionapp,linux'
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${funcIdentityId}': {} } }
  dependsOn: [hostRoles]
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    functionAppConfig: {
      deployment: {
        storage: {
          type: 'blobContainer'
          value: '${hostStorage.properties.primaryEndpoints.blob}app-package'
          authentication: { type: 'UserAssignedIdentity', userAssignedIdentityResourceId: funcIdentityId }
        }
      }
      scaleAndConcurrency: { maximumInstanceCount: 40, instanceMemoryMB: 2048 }
      runtime: { name: 'node', version: '22' }
    }
    siteConfig: {
      minTlsVersion: '1.2'
      appSettings: [
        { name: 'AzureWebJobsStorage__accountName', value: hostStorage.name }
        { name: 'AzureWebJobsStorage__credential', value: 'managedidentity' }
        { name: 'AzureWebJobsStorage__clientId', value: funcClientId }
        { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: appInsightsConnectionString }
        { name: 'AZURE_CLIENT_ID', value: funcClientId }
        { name: 'AZURE_STORAGE_ACCOUNT_URL', value: 'https://${appStorageAccountName}.blob.${environment().suffixes.storage}' }
        { name: 'CONTAINER_NAME', value: 'uploads' }
        { name: 'ACTIVITY_CONTAINER', value: 'nimbus-activity' }
        { name: 'STATE_STORE', value: 'table' }
        { name: 'SCAN_MODE', value: 'defender' }
        { name: 'SCAN_EVENT_TOPIC_ID', value: scanTopicId }
        { name: 'PROCESSING_MODE', value: 'function' }
        { name: 'LOGS_INGESTION_ENDPOINT', value: logsIngestionEndpoint }
        { name: 'LOGS_DCR_IMMUTABLE_ID', value: logsDcrImmutableId }
        { name: 'NIMBUS_ROLE', value: 'worker' } // no web server, no sign-in
        { name: 'AUTH_MODE', value: 'none' }
        { name: 'INSTANCE_NAME', value: 'functions' }
      ]
    }
  }
}

output name string = app.name
output id string = app.id
