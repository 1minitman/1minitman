output "names" {
  description = "Pages project name per app key; CI deploys to these names."
  value       = { for key, project in cloudflare_pages_project.this : key => project.name }
}

output "subdomains" {
  description = "The <name>.pages.dev host per app key (Cloudflare may add a suffix when the name is taken)."
  value       = { for key, project in cloudflare_pages_project.this : key => project.subdomain }
}

output "origins" {
  description = "Browser origins per app key: the custom host when set, and the pages.dev host."
  value = {
    for key, project in cloudflare_pages_project.this : key => compact([
      var.projects[key].hostname == null ? "" : "https://${var.projects[key].hostname}",
      "https://${project.subdomain}",
    ])
  }
}
