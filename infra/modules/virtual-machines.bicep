// Two Ubuntu 24.04 VMs behind the Standard Load Balancer.
//   * zones 1 and 2 (or an availability set when zones are off)
//   * static private IPs 10.20.1.10 / .11, NO public IPs, NO SSH rule
//   * one shared user-assigned managed identity (storage, Key Vault, metrics)
//   * cloud-init installs Node.js 22 + Nginx (HTTPS) + systemd service and
//     pulls the app package from the storage account with the identity
param prefix string
param location string
param tags object
param vmSize string
param useAvailabilityZones bool
param adminUsername string
param adminSshPublicKey string
param subnetId string
param backendPoolId string
param appIdentityId string
param appClientId string
param appPrincipalId string
param appSettings object
param publicHostName string
param storageAccountName string
param keyVaultName string
param loadBalancerId string

var vms = [
  { name: 'vm-${prefix}-1', ip: '10.20.1.10', zone: '1' }
  { name: 'vm-${prefix}-2', ip: '10.20.1.11', zone: '2' }
]
var vmIds = [for vm in vms: resourceId('Microsoft.Compute/virtualMachines', vm.name)]

resource avset 'Microsoft.Compute/availabilitySets@2024-07-01' = if (!useAvailabilityZones) {
  name: 'avail-${prefix}'
  location: location
  tags: tags
  sku: { name: 'Aligned' }
  properties: { platformFaultDomainCount: 2, platformUpdateDomainCount: 2 }
}

resource nics 'Microsoft.Network/networkInterfaces@2024-05-01' = [for vm in vms: {
  name: 'nic-${vm.name}'
  location: location
  tags: tags
  properties: {
    ipConfigurations: [
      {
        name: 'ipconfig1'
        properties: {
          subnet: { id: subnetId }
          privateIPAllocationMethod: 'Static'
          privateIPAddress: vm.ip
          loadBalancerBackendAddressPools: [{ id: backendPoolId }]
        }
      }
    ]
  }
}]

// Settings shared by both VMs + the per-VM instance name.
func toEnvFile(settings object) string => join(map(items(settings), kv => '${kv.key}=${kv.value}'), '\n')

var sharedSettings = union(appSettings, {
  TRUST_PROXY: '1'
  LB_RESOURCE_ID: loadBalancerId
  VM_RESOURCE_IDS: join(vmIds, ',')
  LB_BACKEND_NAMES: join(map(vms, vm => '${vm.ip}=${vm.name}'), ',')
  ENTRA_REDIRECT_URI: 'https://${publicHostName}/auth/callback'
})

var deployEnv = join([
  'STORAGE_ACCOUNT=${storageAccountName}'
  'KEY_VAULT_NAME=${keyVaultName}'
  'AZURE_CLIENT_ID=${appClientId}'
  'PUBLIC_HOST=${publicHostName}'
], '\n')

var template = loadTextContent('../vm/cloud-init.yaml')

resource machines 'Microsoft.Compute/virtualMachines@2024-07-01' = [for (vm, i) in vms: {
  name: vm.name
  location: location
  tags: union(tags, { role: 'web' })
  zones: useAvailabilityZones ? [vm.zone] : null
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${appIdentityId}': {} } }
  properties: {
    availabilitySet: useAvailabilityZones ? null : { id: avset.id }
    hardwareProfile: { vmSize: vmSize }
    storageProfile: {
      imageReference: { publisher: 'Canonical', offer: 'ubuntu-24_04-lts', sku: 'server', version: 'latest' }
      osDisk: { createOption: 'FromImage', diskSizeGB: 30, managedDisk: { storageAccountType: 'Standard_LRS' }, deleteOption: 'Delete' }
    }
    osProfile: {
      computerName: vm.name
      adminUsername: adminUsername
      linuxConfiguration: {
        disablePasswordAuthentication: true
        ssh: { publicKeys: [{ path: '/home/${adminUsername}/.ssh/authorized_keys', keyData: adminSshPublicKey }] }
        patchSettings: { patchMode: 'ImageDefault' }
      }
      customData: base64(replace(replace(replace(replace(replace(replace(template,
        '__APP_ENV_B64__', base64(concat(toEnvFile(union(sharedSettings, { INSTANCE_NAME: vm.name })), '\n'))),
        '__DEPLOY_ENV_B64__', base64(concat(deployEnv, '\n'))),
        '__SERVICE_B64__', base64(replace(loadTextContent('../vm/nimbus-vault.service'), '\r', ''))),
        '__NGINX_B64__', base64(replace(loadTextContent('../vm/nginx.conf'), '\r', ''))),
        '__UPDATE_B64__', base64(replace(loadTextContent('../vm/nimbus-vault-update.sh'), '\r', ''))),
        '\r', ''))
    }
    networkProfile: { networkInterfaces: [{ id: nics[i].id, properties: { deleteOption: 'Delete' } }] }
    diagnosticsProfile: { bootDiagnostics: { enabled: true } } // managed storage, no extra account
  }
}]

// The dashboard reads VM power state and load-balancer metrics (read-only).
resource rgMonitoringReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(resourceGroup().id, appIdentityId, 'monitoring-reader')
  properties: {
    principalId: appPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '43d0d8ad-25c7-4714-9337-8ba259a9fe05')
  }
}

output vmIds array = [for (vm, i) in vms: machines[i].id]
output vmNames array = [for vm in vms: vm.name]
