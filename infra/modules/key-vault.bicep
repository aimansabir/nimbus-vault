// Key Vault (RBAC mode) for the few secrets that are still needed. There is no
// storage account key in it: storage access uses managed identity.
param name string
param location string
param tags object
param appPrincipalId string
param deployerObjectId string
@secure()
param entraClientSecret string = ''
@secure()
param appInsightsConnectionString string = ''

resource kv 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: name
  location: location
  tags: tags
  properties: {
    tenantId: tenant().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 7
    publicNetworkAccess: 'Enabled'
  }
}

// nv-session-secret is NOT managed here: a template value would overwrite it
// on every deployment (signing users out and splitting the two VMs). deploy.ps1
// creates it once if it does not exist and never changes it afterwards.

resource secretEntra 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = if (!empty(entraClientSecret)) {
  parent: kv
  name: 'nv-entra-client-secret'
  properties: { value: entraClientSecret, contentType: 'text/plain' }
}

resource secretAi 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = if (!empty(appInsightsConnectionString)) {
  parent: kv
  name: 'nv-appinsights-connection-string'
  properties: { value: appInsightsConnectionString, contentType: 'text/plain' }
}

// The VMs may READ secrets; the deployer may manage them (e.g. upload the TLS certificate).
resource appReads 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: kv
  name: guid(kv.id, appPrincipalId, 'secrets-user')
  properties: { principalId: appPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '4633458b-17de-408a-b874-0445c86b69e6') }
}

resource deployerManages 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: kv
  name: guid(kv.id, deployerObjectId, 'secrets-officer')
  properties: { principalId: deployerObjectId, principalType: 'User', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7') }
}

// The deployer creates the shared TLS certificate "nv-tls" (infra/scripts/deploy.ps1).
resource deployerCerts 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: kv
  name: guid(kv.id, deployerObjectId, 'certificates-officer')
  properties: { principalId: deployerObjectId, principalType: 'User', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'a4417e6f-fecd-4de8-b567-7b0420556985') }
}

output name string = kv.name
output uri string = kv.properties.vaultUri
