# Terraform — AI Code Review Bot

This directory is the Phase 1 skeleton. It currently defines only the AWS
provider, common tags, and validated variables; no resources are provisioned.

## Planned layout

| Phase | Adds |
|---|---|
| Phase 2 | Secrets Manager entries (GitHub App private key, webhook secret) |
| Phase 3 | SQS queue + DLQ, DynamoDB tables, Lambda functions, API Gateway HTTP API |
| Phase 6 | Least-privilege IAM refinement, log retention policies, alarms |

## Environments

`infrastructure/environments/` holds one `.tfvars` file per environment:
`dev`, `staging`, `production`. Apply with:

```sh
terraform init
terraform plan  -var-file=../../infrastructure/environments/dev.tfvars
terraform apply -var-file=../../infrastructure/environments/dev.tfvars
```

Remote state (S3 backend with locking) is configured before any shared
environment is managed; until then nothing in this directory should be applied
to a shared account.
