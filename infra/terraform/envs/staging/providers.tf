# Credentials come from the environment only:
#   CLOUDFLARE_API_TOKEN, NEON_API_KEY, UPSTASH_EMAIL, UPSTASH_API_KEY.
provider "cloudflare" {}

provider "neon" {}

provider "upstash" {}
