output "postgres_fqdn" {
  value = azurerm_postgresql_flexible_server.this.fqdn
}

output "database_names" {
  value = { for k, d in azurerm_postgresql_flexible_server_database.app : k => d.name }
}
