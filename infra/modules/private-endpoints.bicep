// Profile B (private networking): private endpoints for blob, table and queue
// in snet-private-endpoints, with private DNS zones linked to the VNet so the
// VMs resolve <account>.blob.core.windows.net to a 10.20.2.x address.
// storage.bicep sets the firewall to "Deny" in this profile, so the browser can
// no longer reach Blob Storage directly: the app switches to DOWNLOAD_MODE=proxy
// (files stream through the VMs). See SECURITY.md -> "Profile B" and
// KNOWN_LIMITATIONS.md for the services that then need extra network rules.
param prefix string
param location string
param tags object
param storageAccountId string
param vnetId string
param subnetId string

var services = ['blob', 'table', 'queue']

resource zones 'Microsoft.Network/privateDnsZones@2024-06-01' = [for svc in services: {
  name: 'privatelink.${svc}.${environment().suffixes.storage}'
  location: 'global'
  tags: tags
}]

resource links 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2024-06-01' = [for (svc, i) in services: {
  parent: zones[i]
  name: 'link-${prefix}'
  location: 'global'
  properties: { virtualNetwork: { id: vnetId }, registrationEnabled: false }
}]

resource endpoints 'Microsoft.Network/privateEndpoints@2024-05-01' = [for (svc, i) in services: {
  name: 'pe-${prefix}-${svc}'
  location: location
  tags: tags
  properties: {
    subnet: { id: subnetId }
    privateLinkServiceConnections: [
      { name: 'storage-${svc}', properties: { privateLinkServiceId: storageAccountId, groupIds: [svc] } }
    ]
  }
}]

resource dnsGroups 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = [for (svc, i) in services: {
  parent: endpoints[i]
  name: 'default'
  properties: { privateDnsZoneConfigs: [{ name: svc, properties: { privateDnsZoneId: zones[i].id } }] }
}]

output endpointIds array = [for (svc, i) in services: endpoints[i].id]
