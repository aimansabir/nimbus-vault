// Log Analytics workspace, Application Insights, storage diagnostic logs and -
// for the security profile - the Logs Ingestion pipeline (DCE + DCR + custom
// table NimbusVaultEvents_CL) the app uses to send structured security events.
param prefix string
param location string
param tags object
param storageAccountName string
param appPrincipalId string
@description('Functions identity: it records malware.detected, which the malware rule needs.')
param funcPrincipalId string = ''
param deploySecurity bool

resource sa 'Microsoft.Storage/storageAccounts@2023-05-01' existing = {
  name: storageAccountName
}

resource law 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: 'log-${prefix}'
  location: location
  tags: tags
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
    workspaceCapping: { dailyQuotaGb: 1 } // hard cap: protects the student budget
  }
}

resource ai 'Microsoft.Insights/components@2020-02-02' = {
  name: 'appi-${prefix}'
  location: location
  tags: tags
  kind: 'web'
  properties: { Application_Type: 'web', WorkspaceResourceId: law.id, DisableLocalAuth: false }
}

// Storage data-plane logs (who read/wrote/deleted which blob) -> Log Analytics.
resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' existing = {
  parent: sa
  name: 'default'
}

resource blobDiag 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  scope: blobService
  name: 'to-log-analytics'
  properties: {
    workspaceId: law.id
    logs: [
      { category: 'StorageRead', enabled: true }
      { category: 'StorageWrite', enabled: true }
      { category: 'StorageDelete', enabled: true }
    ]
    metrics: [{ category: 'Transaction', enabled: true }]
  }
}

// ---------- custom security events from the app ----------
resource table 'Microsoft.OperationalInsights/workspaces/tables@2022-10-01' = if (deploySecurity) {
  parent: law
  name: 'NimbusVaultEvents_CL'
  properties: {
    retentionInDays: 30
    schema: {
      name: 'NimbusVaultEvents_CL'
      columns: [
        { name: 'TimeGenerated', type: 'datetime' }
        { name: 'EventType', type: 'string' }
        { name: 'Outcome', type: 'string' }
        { name: 'Severity', type: 'string' }
        { name: 'UserId', type: 'string' }
        { name: 'ClientIp', type: 'string' }
        { name: 'FileId', type: 'string' }
        { name: 'Detail', type: 'string' }
        { name: 'CorrelationId', type: 'string' }
        { name: 'Instance', type: 'string' }
        { name: 'App', type: 'string' }
      ]
    }
  }
}

resource dce 'Microsoft.Insights/dataCollectionEndpoints@2023-03-11' = if (deploySecurity) {
  name: 'dce-${prefix}'
  location: location
  tags: tags
  properties: { networkAcls: { publicNetworkAccess: 'Enabled' } }
}

resource dcr 'Microsoft.Insights/dataCollectionRules@2023-03-11' = if (deploySecurity) {
  name: 'dcr-${prefix}-events'
  location: location
  tags: tags
  dependsOn: [table]
  properties: {
    dataCollectionEndpointId: dce.id
    streamDeclarations: {
      'Custom-NimbusVaultEvents_CL': {
        columns: [
          { name: 'TimeGenerated', type: 'datetime' }
          { name: 'EventType', type: 'string' }
          { name: 'Outcome', type: 'string' }
          { name: 'Severity', type: 'string' }
          { name: 'UserId', type: 'string' }
          { name: 'ClientIp', type: 'string' }
          { name: 'FileId', type: 'string' }
          { name: 'Detail', type: 'string' }
          { name: 'CorrelationId', type: 'string' }
          { name: 'Instance', type: 'string' }
          { name: 'App', type: 'string' }
        ]
      }
    }
    destinations: { logAnalytics: [{ name: 'law', workspaceResourceId: law.id }] }
    dataFlows: [{ streams: ['Custom-NimbusVaultEvents_CL'], destinations: ['law'], transformKql: 'source', outputStream: 'Custom-NimbusVaultEvents_CL' }]
  }
}

// The app identity may only PUBLISH to this one DCR.
resource publish 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (deploySecurity) {
  scope: dcr
  name: guid(dcr.id, appPrincipalId, 'metrics-publisher')
  properties: { principalId: appPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '3913510d-42f4-4e42-8a64-420c390055eb') }
}

// The Functions identity publishes too: the scan worker records malware.detected
// (found live: without this role the "malware uploaded" rule could never fire).
resource publishFunc 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (deploySecurity && !empty(funcPrincipalId)) {
  scope: dcr
  name: guid(dcr.id, funcPrincipalId, 'metrics-publisher')
  properties: { principalId: funcPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '3913510d-42f4-4e42-8a64-420c390055eb') }
}

output workspaceId string = law.id
output workspaceName string = law.name
output appInsightsConnectionString string = ai.properties.ConnectionString
output logsIngestionEndpoint string = deploySecurity ? dce.properties.logsIngestion.endpoint : ''
output dcrImmutableId string = deploySecurity ? dcr.properties.immutableId : ''
