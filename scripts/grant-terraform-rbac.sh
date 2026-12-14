#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "Usage: $0 <subscription-id> <client-id> <resource-group-name>"
  echo "Example: $0 00000000-0000-0000-0000-000000000000 11111111-1111-1111-1111-111111111111 rg-sed-dev"
  exit 1
fi

subscription_id="$1"
client_id="$2"
resource_group_name="$3"

az account set --subscription "$subscription_id"

principal_object_id="$(az ad sp show --id "$client_id" --query id -o tsv)"
if [ -z "$principal_object_id" ]; then
  echo "Could not resolve service principal object ID for client ID $client_id." >&2
  exit 1
fi

resource_group_id="$(az group show --name "$resource_group_name" --query id -o tsv)"
if [ -z "$resource_group_id" ]; then
  echo "Resource group $resource_group_name does not exist." >&2
  exit 1
fi

az role assignment create \
  --assignee-object-id "$principal_object_id" \
  --assignee-principal-type ServicePrincipal \
  --role "User Access Administrator" \
  --scope "$resource_group_id"
