// Microsoft Sentinel on the Log Analytics workspace + six scheduled analytics
// rules from sentinel/rules/*.kql. detectionProfile switches the thresholds
// between DEMO values (easy to trigger in a presentation) and REALISTIC values.
// PAID after the 31-day free trial - see COST_ESTIMATE.md.
param workspaceName string
param appPrincipalId string
@allowed(['demo', 'realistic'])
param detectionProfile string = 'demo'

resource law 'Microsoft.OperationalInsights/workspaces@2023-09-01' existing = {
  name: workspaceName
}

resource onboarding 'Microsoft.SecurityInsights/onboardingStates@2024-03-01' = {
  scope: law
  name: 'default'
  properties: {}
}

var demo = detectionProfile == 'demo'
var rules = [
  {
    id: 'nv-excessive-downloads'
    name: 'Nimbus Vault - excessive downloads by one account'
    severity: 'Medium'
    tactics: ['Exfiltration', 'Collection']
    query: replace(loadTextContent('../../sentinel/rules/excessive-downloads.kql'), 'let threshold = 15;', 'let threshold = ${demo ? 15 : 200};')
    entities: 'user'
  }
  {
    id: 'nv-failed-signins'
    name: 'Nimbus Vault - repeated failed sign-ins from one IP'
    severity: 'Medium'
    tactics: ['CredentialAccess']
    query: replace(loadTextContent('../../sentinel/rules/failed-signins.kql'), 'let threshold = 5;', 'let threshold = ${demo ? 5 : 20};')
    entities: 'ip'
  }
  {
    id: 'nv-mass-deletion'
    name: 'Nimbus Vault - mass deletion by one account'
    severity: 'High'
    tactics: ['Impact']
    query: replace(loadTextContent('../../sentinel/rules/mass-deletion.kql'), 'let threshold = 8;', 'let threshold = ${demo ? 8 : 50};')
    entities: 'user'
  }
  {
    id: 'nv-unauthorized-storage'
    name: 'Nimbus Vault - unauthorized requests to the storage account'
    severity: 'Medium'
    tactics: ['Discovery', 'InitialAccess']
    query: replace(loadTextContent('../../sentinel/rules/unauthorized-storage-access.kql'), 'let threshold = 10;', 'let threshold = ${demo ? 10 : 100};')
    entities: 'ip'
  }
  {
    id: 'nv-unexpected-auth'
    name: 'Nimbus Vault - storage accessed with account key, key-signed SAS or anonymously'
    severity: 'High'
    tactics: ['CredentialAccess', 'DefenseEvasion']
    query: loadTextContent('../../sentinel/rules/unexpected-auth-method.kql')
    entities: 'ip'
  }
  {
    id: 'nv-malware-upload'
    name: 'Nimbus Vault - malware uploaded (correlated with uploader)'
    severity: 'High'
    tactics: ['Execution', 'InitialAccess']
    query: loadTextContent('../../sentinel/rules/malware-upload-correlation.kql')
    entities: 'user'
  }
]

resource alertRules 'Microsoft.SecurityInsights/alertRules@2023-02-01' = [for r in rules: {
  scope: law
  name: r.id
  kind: 'Scheduled'
  dependsOn: [onboarding]
  properties: {
    displayName: r.name
    description: 'Defined in sentinel/rules/${r.id}. Documentation: SENTINEL_SETUP.md.'
    severity: r.severity
    enabled: true
    query: r.query
    queryFrequency: 'PT5M'
    queryPeriod: 'PT1H'
    triggerOperator: 'GreaterThan'
    triggerThreshold: 0
    suppressionDuration: 'PT1H'
    suppressionEnabled: false
    tactics: r.tactics
    eventGroupingSettings: { aggregationKind: 'AlertPerResult' }
    entityMappings: r.entities == 'user'
      ? [
          { entityType: 'Account', fieldMappings: [{ identifier: 'Name', columnName: 'UserId' }] }
          { entityType: 'IP', fieldMappings: [{ identifier: 'Address', columnName: 'ClientIp' }] }
        ]
      : [{ entityType: 'IP', fieldMappings: [{ identifier: 'Address', columnName: 'ClientIp' }] }]
    incidentConfiguration: {
      createIncident: true
      groupingConfiguration: { enabled: true, reopenClosedIncident: false, lookbackDuration: 'PT1H', matchingMethod: 'AllEntities', groupByEntities: [], groupByAlertDetails: [], groupByCustomDetails: [] }
    }
  }
}]

// The web app may READ incidents for the Security Incidents page.
resource appReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: law
  name: guid(law.id, appPrincipalId, 'sentinel-reader')
  properties: { principalId: appPrincipalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '8d289c81-5878-46d4-8554-54e1e3d8b5cb') }
}

output ruleIds array = [for (r, i) in rules: alertRules[i].id]
