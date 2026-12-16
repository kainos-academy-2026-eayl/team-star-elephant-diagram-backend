variable "resource_group_name" {
  type = string
}

variable "location" {
  type    = string
  default = "uksouth"
}

variable "server_name" {
  type        = string
  description = "Globally unique; becomes <server_name>.postgres.database.azure.com."
}

variable "postgres_sku" {
  type    = string
  default = "B_Standard_B1ms"
}

variable "admin_password" {
  description = "Server admin password; operators only, never used by the apps."
  type        = string
  sensitive   = true
  ephemeral   = true
}

variable "admin_password_version" {
  description = "Increment when rotating admin_password."
  type        = number
  default     = 1
}

variable "admin_ip_allowlist" {
  description = "Optional operator IPv4 addresses for psql access, name => IPv4."
  type        = map(string)
  default     = {}
}

variable "create_delete_lock" {
  description = "Create the CanNotDelete lock in Terraform. Needs Owner or User Access Administrator; set false and add the lock in the portal otherwise."
  type        = bool
  default     = true
}

variable "tags" {
  type    = map(string)
  default = {}
}
