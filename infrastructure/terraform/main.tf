locals {
  name_prefix = "ai-code-review-bot-${var.environment}"
}

# Infrastructure skeleton — Phase 1.
#
# Resource modules are added per roadmap phase:
#   Phase 3: SQS review queue + DLQ, DynamoDB job/installation tables,
#            Lambda functions (webhook, worker), API Gateway HTTP API
#   Phase 2: Secrets Manager entries for the GitHub App private key and
#            webhook secret
#   Phase 6: IAM least-privilege refinement, log retention, alerting
#
# Nothing is deployed from this directory yet; CI only verifies that the
# application builds and tests green.
