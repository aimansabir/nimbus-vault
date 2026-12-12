// Azure Standard Load Balancer (layer 4).
//   * health probe: HTTP GET /health/ready on port 80 every 5 s; a VM leaves
//     the pool after 2 consecutive failures (~10 s) - see HIGH_AVAILABILITY.md
//   * rules: TCP 443 and 80 -> backend pool (TLS terminates in Nginx on each VM)
//   * outbound rule: gives the VMs outbound internet (package installs, Azure
//     APIs) without public IPs on the VMs and without NAT Gateway cost
param prefix string
param location string
param tags object
param zoneRedundant bool
@description('DNS label: <label>.<region>.cloudapp.azure.com')
param dnsLabel string

resource pip 'Microsoft.Network/publicIPAddresses@2024-05-01' = {
  name: 'pip-${prefix}-lb'
  location: location
  tags: tags
  sku: { name: 'Standard', tier: 'Regional' }
  zones: zoneRedundant ? ['1', '2', '3'] : null
  properties: { publicIPAllocationMethod: 'Static', publicIPAddressVersion: 'IPv4', idleTimeoutInMinutes: 4, dnsSettings: { domainNameLabel: dnsLabel } }
}

var lbName = 'lb-${prefix}'
var feId = resourceId('Microsoft.Network/loadBalancers/frontendIPConfigurations', lbName, 'fe-public')
var poolId = resourceId('Microsoft.Network/loadBalancers/backendAddressPools', lbName, 'pool-web')
var probeId = resourceId('Microsoft.Network/loadBalancers/probes', lbName, 'probe-ready')

resource lb 'Microsoft.Network/loadBalancers@2024-05-01' = {
  name: lbName
  location: location
  tags: tags
  sku: { name: 'Standard', tier: 'Regional' }
  properties: {
    frontendIPConfigurations: [{ name: 'fe-public', properties: { publicIPAddress: { id: pip.id } } }]
    backendAddressPools: [{ name: 'pool-web' }]
    probes: [
      {
        name: 'probe-ready'
        properties: { protocol: 'Http', port: 80, requestPath: '/health/ready', intervalInSeconds: 5, probeThreshold: 2 }
      }
    ]
    loadBalancingRules: [for port in [443, 80]: {
      name: 'rule-${port}'
      properties: {
        frontendIPConfiguration: { id: feId }
        backendAddressPool: { id: poolId }
        probe: { id: probeId }
        protocol: 'Tcp'
        frontendPort: port
        backendPort: port
        enableFloatingIP: false
        idleTimeoutInMinutes: 15
        enableTcpReset: true
        loadDistribution: 'Default'
        disableOutboundSnat: true
      }
    }]
    outboundRules: [
      {
        name: 'outbound-web'
        properties: {
          frontendIPConfigurations: [{ id: feId }]
          backendAddressPool: { id: poolId }
          protocol: 'All'
          allocatedOutboundPorts: 10000
          idleTimeoutInMinutes: 4
          enableTcpReset: true
        }
      }
    ]
  }
}

output id string = lb.id
output backendPoolId string = poolId
output publicIp string = pip.properties.ipAddress
output fqdn string = pip.properties.dnsSettings.fqdn
