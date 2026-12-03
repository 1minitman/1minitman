output "bucket_names" {
  description = "Bucket name per role; OPS-02 copies them into the R2_BUCKET_* host variables."
  value       = { for key, bucket in cloudflare_r2_bucket.this : key => bucket.name }
}

output "s3_endpoint" {
  description = "S3 endpoint of the buckets, for R2_ENDPOINT. A bucket created in a jurisdiction is reached at that jurisdiction's endpoint (GAP-MOD00-38 (e))."
  value       = var.jurisdiction == "default" ? "https://${var.account_id}.r2.cloudflarestorage.com" : "https://${var.account_id}.${var.jurisdiction}.r2.cloudflarestorage.com"
}
