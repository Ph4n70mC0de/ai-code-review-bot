# Review pipeline queue (Phase 3).
#
# Standard (non-FIFO) queue: webhook deliveries already converge on one job
# per (installation, repository, PR, head SHA) through the jobKey uniqueness
# in DynamoDB, so FIFO's per-message deduplication is not needed and its
# throughput limits would work against burst tolerance.

resource "aws_sqs_queue" "review_dead_letter" {
  name                      = "${local.name_prefix}-review-dlq"
  message_retention_seconds = 1209600 # 14 days — enough to investigate after alerts
}

resource "aws_sqs_queue" "review_jobs" {
  name                       = "${local.name_prefix}-review-jobs"
  visibility_timeout_seconds = 300 # must exceed the longest review worker invocation
  message_retention_seconds  = 345600

  # Retry policy: ~5 receive attempts (visibility 300s apart), then the
  # dead-letter queue. The worker marks the job DEAD_LETTER at the same
  # threshold; this count must stay in sync with WorkerOptions.maxReceiveCount.
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.review_dead_letter.arn
    maxReceiveCount     = 5
  })
}
