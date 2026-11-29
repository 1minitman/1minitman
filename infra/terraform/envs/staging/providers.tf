# Credentials come from the environment only:
#   CLOUDFLARE_API_TOKEN, NEON_API_KEY, UPSTASH_EMAIL, UPSTASH_API_KEY, RAILWAY_TOKEN (a Railway
#   account or workspace token, not the project token CI deploys with).
provider "cloudflare" {}

provider "neon" {}

provider "upstash" {}

provider "railway" {}
