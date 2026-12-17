resource_group_name = "rg-sed-shared"
server_name         = "psql-sed-shared"
tags                = { project = "team-star-elephant" }
# The team has Contributor only, which cannot create resource locks; an Owner can add it later.
create_delete_lock = false
