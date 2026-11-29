output "bucket_names" {
  description = "Bucket name per role; OPS-02 copies them into the R2_BUCKET_* host variables."
  value       = { for key, bucket in cloudflare_r2_bucket.this : key => bucket.name }
}
