# Deployment Guide — AI Code Review Bot

This guide covers provisioning, secret bootstrap, GitHub App wiring, automated OIDC CI/CD deployment, post-deploy verification, progressive rollout, and emergency rollback for the serverless AWS CDK stack.

Related operational documents:

- Architecture overview: [`docs/ARCHITECTURE.md`](./ARCHITECTURE.md)
- Threat model & security controls: [`docs/THREAT_MODEL.md`](./THREAT_MODEL.md)
- Data retention & lifecycle: [`docs/DATA_RETENTION.md`](./DATA_RETENTION.md)
- Day-2 operations & incident runbook: [`docs/OPERATIONS_RUNBOOK.md`](./OPERATIONS_RUNBOOK.md)

---

## 1. Prerequisites

Ensure the following tools and accounts are available locally before manual deployment or CI setup:

- **Node.js `22.x`** and `npm` (matching the AWS Lambda runtime in `infra/stacks/ai-code-review-bot-stack.ts` and `.github/workflows/*.yml`).
- **AWS CLI v2** configured with an IAM principal able to bootstrap CDK and provision IAM roles, KMS keys, DynamoDB, SQS, Secrets Manager, Lambda, S3, and CloudWatch resources.
- **AWS CDK v2 CLI** (`npx cdk --version`).
- A **GitHub App** owned by the target organization or maintainer account.
- An **OpenAI API key** with spend limits appropriate for staging or production volume.

Verify build and infrastructure synthesis cleanly before deploying:

```bash
npm ci
npm run build
npm run cdk:synth
npm run release:check
```

---

## 2. AWS Account & CDK Bootstrap

Bootstrap every target AWS account/region pair once before running `cdk deploy`:

```bash
npx cdk bootstrap aws://<ACCOUNT_ID>/<AWS_REGION>
```

The CDK app in `infra/app.ts` resolves stack configuration from `-c env=<environment>` (or `APP_ENV`):

| Environment   | Stack Name                    |
| ------------- | ----------------------------- |
| `development` | `AiCodeReviewBot-development` |
| `staging`     | `AiCodeReviewBot-staging`     |
| `production`  | `AiCodeReviewBot-production`  |

---

## 3. GitHub Actions OIDC Federation Setup

`.github/workflows/deploy.yml` authenticates to AWS with **short-lived GitHub OIDC tokens** (`aws-actions/configure-aws-credentials@v5`) rather than long-lived IAM access keys.

1. In AWS IAM, ensure an **OIDC Identity Provider** exists for `https://token.actions.githubusercontent.com` with audience `sts.amazonaws.com`.
2. Create an IAM role for GitHub Actions deployments (separately scoped per environment or stack prefix) with a trust policy restricting `sub` to your repository and environment/branch:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com"
        },
        "StringLike": {
          "token.actions.githubusercontent.com:sub": [
            "repo:<OWNER>/<REPO>:ref:refs/heads/main",
            "repo:<OWNER>/<REPO>:environment:staging",
            "repo:<OWNER>/<REPO>:environment:production"
          ]
        }
      }
    }
  ]
}
```

3. Grant the deploy role permissions needed by AWS CDK (`sts:AssumeRole` on the `cdk-hnb659fds-*` bootstrap roles in the target account/region).

---

## 4. GitHub App Registration

Create distinct GitHub Apps for **staging** and **production** so credentials, webhooks, and rate-limit budgets stay isolated.

Configure these **Repository Permissions**:

| Permission    | Access       | Purpose                                                                 |
| ------------- | ------------ | ----------------------------------------------------------------------- |
| Checks        | Read & write | Create and update `AI Code Review` Check Runs                           |
| Pull requests | Read & write | Read PR metadata/files and post advisory PR review comments             |
| Contents      | Read-only    | Fetch changed source files and diff patches (`GET /repos/.../contents`) |
| Metadata      | Read-only    | Mandatory repository metadata access                                    |

Subscribe to these **Webhook Events**:

- `pull_request` (`opened`, `reopened`, `synchronize`, `ready_for_review`, `closed`)
- `check_run` (`rerequested`)
- `installation`
- `installation_repositories`

After deploying the CDK stack and recording the `WebhookApiUrl` output, set the GitHub App **Webhook URL** to:

```text
https://<API_ID>.execute-api.<REGION>.amazonaws.com/webhooks/github
```

---

## 5. AWS Secrets Manager Entries

The stack creates three KMS-encrypted Secrets Manager containers:

- `GithubWebhookSecret` — HMAC-SHA256 webhook secret shared with the GitHub App.
- `GithubAppPrivateKeySecret` — GitHub App ID and RSA private key PEM (never committed to git or stored in Lambda environment variables).
- `OpenAiApiKeySecret` — OpenAI API bearer key for `OpenAIReviewProvider`.

Inspect the exact generated secret ARNs on a deployed stack:

```bash
aws cloudformation describe-stack-resources \
  --stack-name AiCodeReviewBot-staging \
  --query "StackResources[?ResourceType=='AWS::SecretsManager::Secret'].[LogicalResourceId,PhysicalResourceId]" \
  --output table
```

Populate each secret out-of-band (never echo secrets in CI logs or shell history):

```bash
# Webhook HMAC secret (plaintext or JSON depending on secret value convention)
aws secretsmanager put-secret-value \
  --secret-id <GithubWebhookSecretArn> \
  --secret-string "<GENERATED_WEBHOOK_SECRET>"

# GitHub App private key + App ID
aws secretsmanager put-secret-value \
  --secret-id <GithubAppPrivateKeySecretArn> \
  --secret-string file://github-app-secret.json

# OpenAI API key
aws secretsmanager put-secret-value \
  --secret-id <OpenAiApiKeySecretArn> \
  --secret-string "<OPENAI_API_KEY>"
```

Delete local temporary secret files (`github-app-secret.json`) immediately after upload.

---

## 6. GitHub Repository & Environment Configuration

Configure **GitHub Environments** (`staging` and `production`) under **Settings -> Environments**:

1. **`staging` environment**:
   - Secret `AWS_DEPLOY_ROLE_ARN`: OIDC IAM role ARN for staging deployments.
   - Secret `STAGING_WEBHOOK_SECRET`: Must match the `GithubWebhookSecret` value in `AiCodeReviewBot-staging` so automated smoke tests and `E2E_LIVE` ping verification pass.
   - Variable `AWS_REGION`: Target AWS region (defaults to `us-east-1` if omitted).
2. **`production` environment**:
   - Enable **Required reviewers** (manual approval gate before production deployment runs).
   - Optionally restrict deployment branches to `main`.
   - Secret `AWS_DEPLOY_ROLE_ARN`: OIDC IAM role ARN for production deployments.
   - Secret `PROD_WEBHOOK_SECRET`: Must match the `GithubWebhookSecret` value in `AiCodeReviewBot-production`.
   - Variable `AWS_REGION`: Target AWS region (defaults to `us-east-1` if omitted).

Configure this **Repository variable** under **Settings -> Secrets and variables -> Actions -> Variables**:

- `ENABLE_AUTO_DEPLOY_STAGING`: Set to `true` to enable automatic staging deploys on pushes to `main` (it must be a **Repository** variable rather than an environment variable because GitHub evaluates the job-level `if:` condition before loading the `staging` environment).

---

## 7. Deployment Flows

### Automated CD (`.github/workflows/deploy.yml`)

- **Staging:** Pushes to `main` always run the `verify` job (`format:check`, `lint`, `typecheck`, `test`, `release:check`, `build`, `cdk:synth`). `deploy-staging` runs automatically on push only when repository variable `ENABLE_AUTO_DEPLOY_STAGING` is set to `true` (otherwise it skips cleanly on push and can be triggered manually via **Actions -> Deploy -> Run workflow** with `target_env = staging`). When it runs, it deploys `AiCodeReviewBot-staging`, executes `npm run smoke:endpoint`, and (when `STAGING_WEBHOOK_SECRET` is set) runs the live endpoint check (`E2E_LIVE=true npm run test:e2e`).
- **Production:** Trigger manually via **Actions -> Deploy -> Run workflow** with `target_env = production`. Once an authorized reviewer approves the `production` environment gate, the workflow deploys `AiCodeReviewBot-production` and runs `npm run smoke:endpoint`.

### Manual CDK Deployment

```bash
# Build JS bundle from TypeScript sources first
npm run build

# Inspect infrastructure changes
npx cdk diff AiCodeReviewBot-staging -c env=staging

# Deploy staging and save outputs
npx cdk deploy AiCodeReviewBot-staging \
  -c env=staging \
  --outputs-file cdk-outputs-staging.json

# Deploy production with approval prompt
npx cdk deploy AiCodeReviewBot-production \
  -c env=production \
  --outputs-file cdk-outputs-production.json
```

Key CloudFormation outputs emitted by every stack:

- `WebhookApiUrl`
- `ReviewJobsTableName`
- `ReviewQueueUrl`
- `ReviewDlqUrl`
- `OutboxStreamDlqUrl`
- `AlertsTopicArn`
- `OperationalDashboardName`

Optional stack configuration parameters (pass via CDK context `-c` or environment variables):

- `-c alertEmail=<EMAIL>` (or `ALERT_EMAIL`) — attaches an email subscription to `AlertsTopicArn` (no subscription is created when omitted).
- `enableArtifactsBucket` (in `infra/config/environment.ts`) — defaults to `false` for least-privilege IAM because source and diffs are processed in memory; enable only when oversized artifact persistence is explicitly required.
- Worker runtime controls configured on `ReviewWorkerFunction`: `ENABLE_IN_PROGRESS_CHECK_RUN` (default `true`), `SCANNER_FUNCTION_NAME` (invokes the isolated, zero-credential `StaticScannerFunction` Lambda), `MAX_MODEL_CALLS_PER_REVIEW` (default `3`), `MAX_COST_PER_REVIEW_USD` (default `0.05`), `MAX_WEEKLY_BUDGET_USD` (default `150`), `MAX_INSTALLATION_WEEKLY_BUDGET_USD` (default `25`), and `MAX_REVIEWS_PER_INSTALLATION_PER_HOUR` (default `30`).
- Repository maintainers may also add `.ai-code-review.json` on the repository's **base branch** (`baseSha`) to opt out or narrow review scope/caps (operator DynamoDB overrides take precedence for security ceilings).
- All GitHub Actions in `.github/workflows/*.yml` are pinned to verified 40-character commit SHAs (`npm run release:check` enforces `workflow_action_pinning`).

Validate curated learning resource links periodically before releases:

```bash
npm run ops:validate-catalogue
```

---

## 8. Post-Deploy Verification

Run the HTTP endpoint smoke check against any deployed API Gateway endpoint:

```bash
SMOKE_WEBHOOK_SECRET="<WEBHOOK_SECRET>" \
  npm run smoke:endpoint -- --url "https://<API_ID>.execute-api.<REGION>.amazonaws.com"
```

The smoke script (`scripts/smoke-check-endpoint.ts`) asserts:

1. `GET /health` returns HTTP `200` with `{ "status": "ok" }`.
2. Unsigned `POST /webhooks/github` requests fail with HTTP `401`.
3. Forged-signature `POST /webhooks/github` requests fail with HTTP `401`.
4. When `SMOKE_WEBHOOK_SECRET` is provided, a signed GitHub `ping` webhook returns HTTP `200` with `{ "outcome": "pong" }` (without ever printing the secret).

To execute the gated E2E suite against the live endpoint:

```bash
E2E_LIVE=true \
E2E_BASE_URL="https://<API_ID>.execute-api.<REGION>.amazonaws.com" \
E2E_WEBHOOK_SECRET="<WEBHOOK_SECRET>" \
  npm run test:e2e
```

---

## 9. Progressive Production Rollout Checklist

Follow a staged blast-radius rollout on initial production launch:

1. **Private beta / shadow mode:**
   - Install the GitHub App on 1–2 internal test repositories first.
   - Optionally start `ReviewWorkerFunction` with `ENABLE_INLINE_PUBLICATION=false` so Check Runs publish summaries without posting inline PR review threads until maintainers validate noise levels.
2. **Selected OSS canary repositories:**
   - Enable `ENABLE_INLINE_PUBLICATION=true` and invite selected pilot repositories.
   - Monitor CloudWatch alarms, OpenAI token spend, Check Run completion rate, and false-positive reports for 48–72 hours.
3. **General availability:**
   - Open installation to the target open-source community while keeping daily/monthly cost caps and SQS concurrency limits active.

---

## 10. Instant Kill-Switches & Rollback

### Immediate Feature Kill-Switches (No Code Rebuild Required)

Update `ReviewWorkerFunction` environment variables via AWS CLI or Console to immediately degrade or pause risky stages:

- **Disable LLM calls immediately** (keeps deterministic static analysis Check Runs operating):
  Set `ENABLE_AI_ANALYSIS=false` on the review worker Lambda.
- **Disable inline PR review comments** (Check Run summary continues cleanly):
  Set `ENABLE_INLINE_PUBLICATION=false` on the review worker Lambda.

### Code / Infrastructure Rollback

1. Revert the offending commit on `main` (triggering automated staging redeployment) and re-run **Deploy -> `production`** after reviewer sign-off, **or**
2. Check out the previous known-good release tag, run `npm ci && npm run build`, and execute `npx cdk deploy AiCodeReviewBot-production -c env=production`.
3. If messages accumulated in `ReviewDlqUrl` or `OutboxStreamDlqUrl` during an incident, follow [`docs/OPERATIONS_RUNBOOK.md`](./OPERATIONS_RUNBOOK.md) and use `scripts/replay-dlq.ts` after verifying the fix.

---

## 11. Troubleshooting Quick Reference

| Symptom                                                                                          | Likely Cause                                                                   | Action                                                                                           |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `GET /webhooks/github` or `POST /webhooks/github` returns `401` for legitimate GitHub deliveries | `GithubWebhookSecret` mismatch with GitHub App configuration                   | Verify Secrets Manager secret value matches the GitHub App webhook secret (no trailing newline). |
| `deploy-staging` OIDC step fails with `Not authorized to perform sts:AssumeRoleWithWebIdentity`  | IAM OIDC `sub` condition does not allow branch `main` or environment `staging` | Update the IAM role trust policy to include `repo:<OWNER>/<REPO>:environment:staging`.           |
| Check Runs publish partial results with `ai_provider_unavailable`                                | `OpenAiApiKeySecret` empty/expired or OpenAI upstream rate limit/outage        | Verify `OpenAiApiKeySecret` value and inspect CloudWatch structured logs by `correlation_id`.    |
| Queue messages land in `ReviewDlqUrl`                                                            | Repeated `429`/5xx upstream errors or malformed secret/config                  | Inspect DLQ payload, fix root cause, then replay safely using `scripts/replay-dlq.ts`.           |
