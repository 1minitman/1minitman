terraform {
  required_version = "~> 1.16.0"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "5.29.0"
    }
    neon = {
      source  = "kislerdm/neon"
      version = "0.18.0"
    }
    upstash = {
      source  = "upstash/upstash"
      version = "2.1.0"
    }
  }

  # State lives outside the repository (Recommendation: an R2 bucket through the S3 API). The
  # settings are passed at init: `terraform init -backend-config=backend.hcl`. backend.hcl is
  # never committed; backend.hcl.example lists its keys.
  backend "s3" {}
}
