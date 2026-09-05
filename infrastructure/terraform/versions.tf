terraform {
  required_version = ">= 1.9.0"

  # Remote state backend configuration lands with the first real resources in
  # Phase 3. State must be stored remotely (S3 + DynamoDB locking) before any
  # shared environment is managed by Terraform.
  # backend "s3" {}
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      Project     = "ai-code-review-bot"
      Environment = var.environment
      ManagedBy   = "terraform"
    }
  }
}
