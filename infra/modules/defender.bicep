// Microsoft Defender for Storage on the primary account only (resource-level
// setting, so other accounts in the subscription are not charged):
//   * on-upload malware scanning with a monthly GB cap
//   * scan results published to a custom Event Grid topic
//   * sensitive data discovery OFF (not needed, avoids extra charges)
// PAID: see COST_ESTIMATE.md before enabling.
param prefix string
param location string
param tags object
param storageAccountName string
param capGbPerMonth int

resource sa 'Microsoft.Storage/storageAccounts@2023-05-01' existing = {
  name: storageAccountName
}

// Defender can only publish to a topic with public network access, in the same region.
resource topic 'Microsoft.EventGrid/topics@2024-06-01-preview' = {
  name: 'egt-${prefix}-scan-results'
  location: location
  tags: tags
  properties: { inputSchema: 'EventGridSchema', publicNetworkAccess: 'Enabled' }
}

resource defender 'Microsoft.Security/defenderForStorageSettings@2022-12-01-preview' = {
  scope: sa
  name: 'current'
  properties: {
    isEnabled: true
    overrideSubscriptionLevelSettings: true
    malwareScanning: {
      onUpload: { isEnabled: true, capGBPerMonth: capGbPerMonth }
      scanResultsEventGridTopicResourceId: topic.id
    }
    sensitiveDataDiscovery: { isEnabled: false }
  }
}

output topicId string = topic.id
