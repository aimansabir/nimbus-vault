// User-assigned managed identities. One identity is shared by both VMs so a
// single set of least-privilege role assignments covers the whole web tier.
param location string
param names object
param deploySecurity bool
param tags object

resource app 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: names.appIdentity
  location: location
  tags: tags
}

resource func 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = if (deploySecurity) {
  name: names.funcIdentity
  location: location
  tags: tags
}

resource playbook 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = if (deploySecurity) {
  name: names.playbookIdentity
  location: location
  tags: tags
}

output appIdentityId string = app.id
output appPrincipalId string = app.properties.principalId
output appClientId string = app.properties.clientId
output funcIdentityId string = deploySecurity ? func.id : ''
output funcPrincipalId string = deploySecurity ? func.properties.principalId : ''
output funcClientId string = deploySecurity ? func.properties.clientId : ''
output playbookIdentityId string = deploySecurity ? playbook.id : ''
output playbookPrincipalId string = deploySecurity ? playbook.properties.principalId : ''
