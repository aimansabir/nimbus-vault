// Source half of the object replication policy (see recovery.bicep). Azure
// generates the policy and rule IDs on the destination account first; this
// module applies the same IDs on the source account.
param sourceAccountName string
param destinationAccountId string
param policyId string
param ruleId string

resource source 'Microsoft.Storage/storageAccounts@2023-05-01' existing = {
  name: sourceAccountName
}

resource policy 'Microsoft.Storage/storageAccounts/objectReplicationPolicies@2023-05-01' = {
  parent: source
  name: policyId
  properties: {
    sourceAccount: source.id
    destinationAccount: destinationAccountId
    rules: [{ ruleId: ruleId, sourceContainer: 'uploads', destinationContainer: 'uploads-replica', filters: { minCreationTime: '1601-01-01T00:00:00Z' } }]
  }
}

output policyId string = policy.name
