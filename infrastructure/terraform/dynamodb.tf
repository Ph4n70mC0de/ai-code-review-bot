# Review job persistence (Phase 3).
#
# PK jobId (worker lookups); GSI jobKey-index (webhook idempotency:
# installation:repository:pr:head_sha). Pay-per-request billing is the right
# cost model at 500 PRs/week with bursty traffic; revisit with reserved
# capacity only if cost data justifies it.

resource "aws_dynamodb_table" "review_jobs" {
  name         = "${local.name_prefix}-review-jobs"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "jobId"

  attribute {
    name = "jobId"
    type = "S"
  }

  attribute {
    name = "jobKey"
    type = "S"
  }

  global_secondary_index {
    name            = "jobKey-index"
    hash_key        = "jobKey"
    projection_type = "ALL"
  }

  # Job records hold metadata only — no source code, no diffs, no findings
  # bodies. Retention follows the data-retention policy (Phase 6); the TTL
  # attribute is declared now so the policy can enable it without a table
  # migration.
  ttl {
    attribute_name = "expiresAt"
    enabled        = false
  }
}
