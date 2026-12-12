// Event Grid subscriptions - deployed AFTER the function code is published
// (infra/scripts/deploy.ps1 does this), because Event Grid checks that the
// function endpoint exists when a subscription is created.
//   1. Defender scan results (custom topic) -> onScanResult
//   2. BlobCreated in "uploads" (system topic) -> onBlobCreated (processing)
// Both: retry with back-off for 24 h, then dead-letter to eventgrid-deadletter.
targetScope = 'resourceGroup'

param functionAppName string
param scanTopicName string
param storageAccountName string
#disable-next-line no-unused-params // kept so older deploy scripts still work
param funcIdentityId string = ''

resource func 'Microsoft.Web/sites@2024-04-01' existing = {
  name: functionAppName
}

resource topic 'Microsoft.EventGrid/topics@2024-06-01-preview' existing = {
  name: scanTopicName
}

resource sa 'Microsoft.Storage/storageAccounts@2023-05-01' existing = {
  name: storageAccountName
}

var deadLetter = {
  endpointType: 'StorageBlob'
  properties: { resourceId: sa.id, blobContainerName: 'eventgrid-deadletter' }
}
var retry = { maxDeliveryAttempts: 30, eventTimeToLiveInMinutes: 1440 }

resource scanSub 'Microsoft.EventGrid/topics/eventSubscriptions@2024-06-01-preview' = {
  parent: topic
  name: 'to-onScanResult'
  properties: {
    destination: { endpointType: 'AzureFunction', properties: { resourceId: '${func.id}/functions/onScanResult', maxEventsPerBatch: 1 } }
    filter: { includedEventTypes: ['Microsoft.Security.MalwareScanningResult'] }
    eventDeliverySchema: 'EventGridSchema'
    retryPolicy: retry
    deadLetterDestination: deadLetter
  }
}

// Subscribed directly on the storage account (extension resource). Azure then
// uses the account's one system topic, whoever created it: Defender for Storage
// creates its own hidden one, so a second 'systemTopics' resource is rejected.
resource blobSub 'Microsoft.EventGrid/eventSubscriptions@2024-06-01-preview' = {
  scope: sa
  name: 'uploads-to-onBlobCreated'
  properties: {
    destination: { endpointType: 'AzureFunction', properties: { resourceId: '${func.id}/functions/onBlobCreated', maxEventsPerBatch: 1 } }
    filter: {
      includedEventTypes: ['Microsoft.Storage.BlobCreated']
      subjectBeginsWith: '/blobServices/default/containers/uploads/blobs/'
      advancedFilters: [{ operatorType: 'StringNotIn', key: 'data.api', values: ['SetBlobMetadata'] }]
    }
    eventDeliverySchema: 'EventGridSchema'
    retryPolicy: retry
    deadLetterDestination: deadLetter
  }
}
