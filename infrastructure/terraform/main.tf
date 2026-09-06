locals {
  name_prefix = "ai-code-review-bot-${var.environment}"
}

# Infrastructure skeleton — Phase 1.
#
# Resource modules are added per roadmap phase:
#   DONE Phase 3 (partial): SQS review queue + DLQ (sqs.tf), DynamoDB jobs
#            table (dynamodb.tf). Lambda functions and API Gateway HTTP API
#            wiring are the remaining Phase 3 infrastructure.
#   Phase 2: Secrets Manager entries for the GitHub App private key and
#            webhook secret
#   Phase 6: IAM least-privilege refinement, log retention, alerting
#
# Nothing is deployed from this directory yet; CI only verifies that the
# application builds and tests green.
