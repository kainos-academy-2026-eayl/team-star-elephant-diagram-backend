resource "azurerm_monitor_action_group" "alerts" {
  name                = "ag-sed-alerts-${local.environment}"
  resource_group_name = module.resource_group.name
  short_name          = "sed${local.environment}"
  tags                = local.common_tags

  dynamic "email_receiver" {
    for_each = toset(var.alert_email_addresses)
    content {
      name                    = "alert-${replace(replace(email_receiver.value, "@", "-at-"), ".", "-")}"
      email_address           = email_receiver.value
      use_common_alert_schema = true
    }
  }
}

resource "azurerm_application_insights" "monitoring" {
  name                = "appi-sed-${local.environment}"
  location            = module.resource_group.location
  resource_group_name = module.resource_group.name
  workspace_id        = azurerm_log_analytics_workspace.monitoring.id
  application_type    = "web"
  tags                = local.common_tags
}

resource "azurerm_application_insights_standard_web_test" "frontend_health" {
  name                    = "webtest-sed-frontend-${local.environment}"
  resource_group_name     = module.resource_group.name
  location                = module.resource_group.location
  application_insights_id = azurerm_application_insights.monitoring.id
  enabled                 = true
  frequency               = 300
  timeout                 = 30
  retry_enabled           = true
  geo_locations           = ["emea-ru-msa-edge", "emea-nl-ams-azr", "emea-gb-db3-azr"]
  tags                    = local.common_tags

  request {
    url       = "https://${azurerm_container_app.frontend.ingress[0].fqdn}/health"
    http_verb = "GET"
  }

  validation_rules {
    expected_status_code = 200
    ssl_check_enabled    = true
  }
}

locals {
  monitored_container_apps = {
    backend  = azurerm_container_app.backend.id
    frontend = azurerm_container_app.frontend.id
  }
}

resource "azurerm_monitor_metric_alert" "server_errors" {
  for_each = local.monitored_container_apps

  name                = "alert-sed-${each.key}-5xx-${local.environment}"
  resource_group_name = module.resource_group.name
  scopes              = [each.value]
  description         = "Alert when ${each.key} returns 5xx server errors in ${local.environment}."
  severity            = 2
  frequency           = "PT1M"
  window_size         = "PT5M"
  tags                = local.common_tags

  criteria {
    metric_namespace = "Microsoft.App/containerApps"
    metric_name      = "Requests"
    aggregation      = "Total"
    operator         = "GreaterThan"
    threshold        = 0

    dimension {
      name     = "statusCodeCategory"
      operator = "Include"
      values   = ["5xx"]
    }
  }

  action {
    action_group_id = azurerm_monitor_action_group.alerts.id
  }
}

resource "azurerm_monitor_metric_alert" "high_cpu" {
  for_each = local.monitored_container_apps

  name                = "alert-sed-${each.key}-high-cpu-${local.environment}"
  resource_group_name = module.resource_group.name
  scopes              = [each.value]
  description         = "Alert when ${each.key} sustains high CPU usage (nanocores) in ${local.environment}."
  severity            = 2
  frequency           = "PT5M"
  window_size         = "PT15M"
  tags                = local.common_tags

  criteria {
    metric_namespace = "Microsoft.App/containerApps"
    metric_name      = "UsageNanoCores"
    aggregation      = "Average"
    operator         = "GreaterThan"
    threshold        = var.cpu_alert_threshold_nanocores
  }

  action {
    action_group_id = azurerm_monitor_action_group.alerts.id
  }
}

resource "azurerm_monitor_metric_alert" "availability" {
  name                = "alert-sed-availability-${local.environment}"
  resource_group_name = module.resource_group.name
  scopes = [
    azurerm_application_insights_standard_web_test.frontend_health.id,
    azurerm_application_insights.monitoring.id,
  ]
  description = "Alert when the frontend availability check fails from 2 or more locations in ${local.environment}."
  severity    = 1
  frequency   = "PT1M"
  window_size = "PT5M"
  tags        = local.common_tags

  application_insights_web_test_location_availability_criteria {
    web_test_id           = azurerm_application_insights_standard_web_test.frontend_health.id
    component_id          = azurerm_application_insights.monitoring.id
    failed_location_count = 2
  }

  action {
    action_group_id = azurerm_monitor_action_group.alerts.id
  }
}
