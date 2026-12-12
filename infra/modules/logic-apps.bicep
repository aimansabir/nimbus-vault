// SOAR playbook (Logic Apps Consumption) + Sentinel automation rule.
//
// Incident created by a Nimbus Vault rule
//   -> for each Account entity: queue {action:"restrict"} (the app applies it)
//   -> if severity is High: also queue {action:"suspend"} (the app holds it
//     as "awaiting-approval" until an administrator approves)
//   -> incidents with no Account entity (IP-only rules) get a comment only:
//     there is no user to act on, and IPs are never blocked automatically.
// The playbook authenticates with its managed identity:
//   * Sentinel connector (read incident, add comment) - Microsoft Sentinel Responder
//   * Storage queue REST API - Storage Queue Data Message Sender on ONE queue
// It has NO permission on blobs, account keys, VMs or network rules.
param prefix string
param location string
param tags object
param playbookIdentityId string
param playbookPrincipalId string
param workspaceName string
param storageAccountName string
param queueName string
param sentinelRuleIds array = []
@description('Object ID of the "Azure Security Insights" service principal in your tenant (az ad sp show --id 98785600-1bb7-4fb9-b9fa-19afe2c8a360 --query id -o tsv). Empty = grant the playbook permission in the Portal instead.')
param sentinelAutomationPrincipalId string = ''

resource law 'Microsoft.OperationalInsights/workspaces@2023-09-01' existing = {
  name: workspaceName
}

resource sentinelConnection 'Microsoft.Web/connections@2016-06-01' = {
  name: 'azuresentinel-${prefix}'
  location: location
  tags: tags
  kind: 'V1'
  properties: {
    displayName: 'Nimbus Vault playbook (managed identity)'
    api: { id: subscriptionResourceId('Microsoft.Web/locations/managedApis', location, 'azuresentinel') }
    parameterValueType: 'Alternative'
  }
}

resource playbook 'Microsoft.Logic/workflows@2019-05-01' = {
  name: 'la-${prefix}-soar'
  location: location
  tags: tags
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${playbookIdentityId}': {} } }
  properties: {
    state: 'Enabled'
    definition: loadJsonContent('../../sentinel/playbooks/respond-to-incident.json')
    // Environment values are injected here, so the JSON definition holds none.
    parameters: {
      '$connections': {
        value: {
          azuresentinel: {
            connectionId: sentinelConnection.id
            connectionName: sentinelConnection.name
            id: sentinelConnection.properties.api.id
            connectionProperties: { authentication: { type: 'ManagedServiceIdentity', identity: playbookIdentityId } }
          }
        }
      }
      queueUrl: { value: 'https://${storageAccountName}.queue.${environment().suffixes.storage}/${queueName}/messages' }
      identityId: { value: playbookIdentityId }
    }
  }
}

resource responder 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: law
  name: guid(law.id, playbookPrincipalId, 'sentinel-responder')
  properties: { principalId: playbookPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '3e150937-b8fe-4cfb-8069-0eaf05ecd056') }
}

// Sentinel itself must be allowed to start the playbook (Microsoft Sentinel Automation Contributor).
resource automationContributor 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(sentinelAutomationPrincipalId)) {
  scope: playbook
  name: guid(playbook.id, sentinelAutomationPrincipalId, 'automation-contributor')
  properties: { principalId: sentinelAutomationPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'f4c81013-99ee-4d62-a7ee-b3f1f648599a') }
}

resource automationRule 'Microsoft.SecurityInsights/automationRules@2023-02-01' = if (!empty(sentinelRuleIds)) {
  scope: law
  name: guid(law.id, 'nimbus-vault-respond')
  properties: {
    displayName: 'Nimbus Vault - run response playbook'
    order: 1
    triggeringLogic: {
      isEnabled: true
      triggersOn: 'Incidents'
      triggersWhen: 'Created'
      conditions: [
        {
          conditionType: 'Property'
          conditionProperties: { propertyName: 'IncidentRelatedAnalyticRuleIds', operator: 'Contains', propertyValues: sentinelRuleIds }
        }
      ]
    }
    actions: [
      { order: 1, actionType: 'RunPlaybook', actionConfiguration: { logicAppResourceId: playbook.id, tenantId: tenant().tenantId } }
    ]
  }
}

output playbookId string = playbook.id
