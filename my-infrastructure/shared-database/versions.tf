terraform {
  # Write-only arguments (administrator_password_wo) and ephemeral variables need 1.11+.
  required_version = ">= 1.11.0"

  backend "azurerm" {
    resource_group_name  = "rg-sed-tfstate"
    storage_account_name = "sedtfstate4644"
    container_name       = "tfstate"
    key                  = "backend-shared-database.tfstate"
    use_azuread_auth     = true
  }

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~>4.0"
    }
  }
}

provider "azurerm" {
  features {}
}
