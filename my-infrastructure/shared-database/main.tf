locals {
  tags         = merge({ environment = "shared", managed_by = "terraform" }, var.tags)
  environments = toset(["dev", "prod"])
}

resource "azurerm_resource_group" "this" {
  name     = var.resource_group_name
  location = var.location
  tags     = local.tags
}

resource "azurerm_postgresql_flexible_server" "this" {
  #checkov:skip=CKV_AZURE_136:Accepted: 7-day locally redundant PITR backups are enough for this project; geo-redundant backup adds cost. See README "Security trade-offs".
  #checkov:skip=CKV2_AZURE_57:Accepted: Container Apps environments have no VNet, so a private endpoint is not reachable yet. TLS, per-environment roles and revoked PUBLIC CONNECT apply; private networking is later hardening.
  name                          = var.server_name
  resource_group_name           = azurerm_resource_group.this.name
  location                      = azurerm_resource_group.this.location
  version                       = "17"
  sku_name                      = var.postgres_sku
  storage_mb                    = 32768
  backup_retention_days         = 7
  geo_redundant_backup_enabled  = false
  public_network_access_enabled = true

  administrator_login               = "pgadmin"
  administrator_password_wo         = var.admin_password
  administrator_password_wo_version = var.admin_password_version

  authentication {
    password_auth_enabled         = true
    active_directory_auth_enabled = false
  }

  tags = local.tags

  lifecycle {
    prevent_destroy = true
    ignore_changes  = [zone]
  }
}

resource "azurerm_postgresql_flexible_server_database" "app" {
  for_each  = local.environments
  name      = "sed_${each.key}"
  server_id = azurerm_postgresql_flexible_server.this.id
  charset   = "UTF8"
  collation = "en_US.utf8"

  lifecycle {
    prevent_destroy = true
  }
}

# Same as the portal checkbox "Allow public access from any Azure service within Azure to this server".
resource "azurerm_postgresql_flexible_server_firewall_rule" "azure_services" {
  #checkov:skip=CKV2_AZURE_26:Accepted: Container Apps consumption egress IPs are not fixed, so the backends need the Azure-services rule (0.0.0.0) until VNet integration. See README "Security trade-offs".
  name             = "AllowAllAzureServicesAndResourcesWithinAzureIps"
  server_id        = azurerm_postgresql_flexible_server.this.id
  start_ip_address = "0.0.0.0"
  end_ip_address   = "0.0.0.0"
}

resource "azurerm_postgresql_flexible_server_firewall_rule" "admin" {
  for_each         = var.admin_ip_allowlist
  name             = each.key
  server_id        = azurerm_postgresql_flexible_server.this.id
  start_ip_address = each.value
  end_ip_address   = each.value
}

resource "azurerm_management_lock" "server" {
  count      = var.create_delete_lock ? 1 : 0
  name       = "do-not-delete-shared-postgres"
  scope      = azurerm_postgresql_flexible_server.this.id
  lock_level = "CanNotDelete"
  notes      = "Holds dev and prod data"
}
