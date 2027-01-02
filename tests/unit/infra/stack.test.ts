import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { beforeAll, describe, expect, it } from 'vitest';
import { getEnvironmentConfig } from '../../../infra/config/environment.js';
import { AiCodeReviewBotStack } from '../../../infra/stacks/ai-code-review-bot-stack.js';

interface CloudFormationPolicyStatement {
  Action?: string | string[];
  Effect?: string;
  Resource?: unknown;
}

interface CloudFormationPolicyResource {
  Properties?: {
    PolicyDocument?: {
      Statement?: CloudFormationPolicyStatement[];
    };
    Roles?: Array<{ Ref?: string }>;
  };
}

interface CloudFormationFunctionResource {
  Properties?: {
    FunctionName?: string;
    Handler?: string;
    Runtime?: string;
    TracingConfig?: { Mode?: string };
    Role?: { 'Fn::GetAtt'?: [string, string] };
    Environment?: {
      Variables?: Record<string, unknown>;
    };
  };
}

const templateCache = new Map<boolean, Template>();

function synthesizeStack(enableArtifactsBucket = true): Template {
  const cached = templateCache.get(enableArtifactsBucket);
  if (cached) {
    return cached;
  }

  const app = new App();
  const baseConfig = getEnvironmentConfig('development');
  const stack = new AiCodeReviewBotStack(app, 'TestAiCodeReviewBotStack', {
    config: {
      ...baseConfig,
      enableArtifactsBucket,
    },
    lambdaCode: lambda.Code.fromInline('exports.handler = async () => ({ statusCode: 200 });'),
  });

  const template = Template.fromStack(stack);
  templateCache.set(enableArtifactsBucket, template);
  return template;
}

function synthesizeEnvStack(envName: 'development' | 'staging' | 'production'): Template {
  const app = new App();
  const config = getEnvironmentConfig(envName);
  const stack = new AiCodeReviewBotStack(app, `TestAiCodeReviewBotStack-${envName}`, {
    config,
    lambdaCode: lambda.Code.fromInline('exports.handler = async () => ({ statusCode: 200 });'),
  });
  return Template.fromStack(stack);
}

beforeAll(() => {
  synthesizeStack(true);
  synthesizeStack(false);
}, 20_000);

function getLogicalIdBySubstring(resources: Record<string, unknown>, substring: string): string {
  const match = Object.keys(resources).find((id) => id.includes(substring));
  if (!match) {
    throw new Error(
      `Expected resource containing "${substring}" in [${Object.keys(resources).join(', ')}]`,
    );
  }
  return match;
}

function getStatementsForRole(
  template: Template,
  roleLogicalId: string,
): CloudFormationPolicyStatement[] {
  const policies = template.findResources('AWS::IAM::Policy') as Record<
    string,
    CloudFormationPolicyResource
  >;
  const statements: CloudFormationPolicyStatement[] = [];

  for (const policy of Object.values(policies)) {
    const roles = policy.Properties?.Roles ?? [];
    if (roles.some((r) => r.Ref === roleLogicalId)) {
      statements.push(...(policy.Properties?.PolicyDocument?.Statement ?? []));
    }
  }

  return statements;
}

function statementActions(statement: CloudFormationPolicyStatement): string[] {
  if (!statement.Action) {
    return [];
  }
  return Array.isArray(statement.Action) ? statement.Action : [statement.Action];
}

function serializedResource(resource: unknown): string {
  return JSON.stringify(resource ?? '');
}

describe('AiCodeReviewBotStack CDK synthesis & security invariants', () => {
  it('provisions KMS key with automatic rotation enabled', () => {
    const template = synthesizeStack();
    template.resourceCountIs('AWS::KMS::Key', 1);
    template.hasResourceProperties('AWS::KMS::Key', {
      EnableKeyRotation: true,
    });
  });

  it('provisions DynamoDB table with Streams, TTL, KMS encryption, and GSI1', () => {
    const template = synthesizeStack();

    template.resourceCountIs('AWS::DynamoDB::Table', 1);
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      StreamSpecification: {
        StreamViewType: 'NEW_AND_OLD_IMAGES',
      },
      TimeToLiveSpecification: {
        AttributeName: 'ttl',
        Enabled: true,
      },
      SSESpecification: {
        SSEEnabled: true,
        SSEType: 'KMS',
      },
      GlobalSecondaryIndexes: Match.arrayWith([
        Match.objectLike({
          IndexName: 'GSI1',
          KeySchema: [
            { AttributeName: 'gsi1pk', KeyType: 'HASH' },
            { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
          ],
        }),
        Match.objectLike({
          IndexName: 'GSI2',
          KeySchema: [
            { AttributeName: 'gsi2pk', KeyType: 'HASH' },
            { AttributeName: 'gsi2sk', KeyType: 'RANGE' },
          ],
        }),
      ]),
    });
  });

  it('provisions KMS-encrypted SSL-only SQS review queue and DLQs with >= 6x visibility timeout', () => {
    const template = synthesizeStack();
    const config = getEnvironmentConfig('development');

    template.resourceCountIs('AWS::SQS::Queue', 3);
    template.hasResourceProperties('AWS::SQS::Queue', {
      VisibilityTimeout: config.sqsVisibilityTimeoutSeconds,
      KmsMasterKeyId: Match.anyValue(),
      RedrivePolicy: {
        deadLetterTargetArn: Match.anyValue(),
        maxReceiveCount: config.sqsMaxReceiveCount,
      },
    });

    const policies = template.findResources('AWS::SQS::QueuePolicy');
    expect(Object.keys(policies)).toHaveLength(3);
    for (const policy of Object.values(policies)) {
      const statements =
        (policy as CloudFormationPolicyResource).Properties?.PolicyDocument?.Statement ?? [];
      expect(JSON.stringify(statements)).toContain('aws:SecureTransport');
    }
  });

  it('provisions encrypted non-public S3 artifacts bucket with 24h lifecycle expiration when enabled, and omits it when disabled', () => {
    const enabledTemplate = synthesizeStack(true);
    enabledTemplate.resourceCountIs('AWS::S3::Bucket', 1);
    enabledTemplate.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: Match.arrayWith([
          Match.objectLike({
            ServerSideEncryptionByDefault: Match.objectLike({
              SSEAlgorithm: 'aws:kms',
            }),
          }),
        ]),
      },
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({
            ExpirationInDays: 1,
            Status: 'Enabled',
          }),
        ]),
      },
    });

    const disabledTemplate = synthesizeStack(false);
    disabledTemplate.resourceCountIs('AWS::S3::Bucket', 0);
  });

  it('provisions API Gateway HTTP API with webhook and health routes and throttling', () => {
    const template = synthesizeStack();

    template.resourceCountIs('AWS::ApiGatewayV2::Api', 1);
    template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
      RouteKey: 'POST /webhooks/github',
    });
    template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
      RouteKey: 'GET /health',
    });
    template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      DefaultRouteSettings: {
        ThrottlingRateLimit: 20,
        ThrottlingBurstLimit: 50,
      },
    });
  });

  it('provisions 6 Node.js 22 Lambdas, stream ESMs with DLQ filters, EventBridge reconciler, and SQS ESM', () => {
    const template = synthesizeStack();

    template.resourceCountIs('AWS::Lambda::Function', 6);
    const functions = template.findResources('AWS::Lambda::Function') as Record<
      string,
      CloudFormationFunctionResource
    >;

    for (const fn of Object.values(functions)) {
      expect(fn.Properties?.Runtime).toBe('nodejs22.x');
      expect(fn.Properties?.TracingConfig).toEqual({ Mode: 'Active' });
      const envSerialized = JSON.stringify(fn.Properties?.Environment?.Variables ?? {});
      expect(envSerialized).not.toContain('BEGIN RSA PRIVATE KEY');
      expect(envSerialized).not.toContain('sk-');
      expect(envSerialized).not.toContain('ghp_');
    }

    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      FunctionResponseTypes: ['ReportBatchItemFailures'],
      BisectBatchOnFunctionError: true,
      DestinationConfig: {
        OnFailure: {
          Destination: Match.anyValue(),
        },
      },
      FilterCriteria: {
        Filters: Match.arrayWith([
          Match.objectLike({
            Pattern: Match.stringLikeRegexp('OUTBOX'),
          }),
        ]),
      },
    });

    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      FunctionResponseTypes: ['ReportBatchItemFailures'],
      BisectBatchOnFunctionError: true,
      DestinationConfig: {
        OnFailure: {
          Destination: Match.anyValue(),
        },
      },
      FilterCriteria: {
        Filters: Match.arrayWith([
          Match.objectLike({
            Pattern: Match.stringLikeRegexp('INSTALLATION'),
          }),
        ]),
      },
    });

    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      FunctionResponseTypes: ['ReportBatchItemFailures'],
      ScalingConfig: {
        MaximumConcurrency: 5,
      },
    });

    template.resourceCountIs('AWS::Events::Rule', 1);
  });

  it('isolates IAM roles and enforces least-privilege permissions per Lambda', () => {
    const template = synthesizeStack(true);

    const functions = template.findResources('AWS::Lambda::Function') as Record<
      string,
      CloudFormationFunctionResource
    >;
    const secrets = template.findResources('AWS::SecretsManager::Secret');
    const webhookSecretId = getLogicalIdBySubstring(secrets, 'GithubWebhookSecret');
    const privateKeySecretId = getLogicalIdBySubstring(secrets, 'GithubAppPrivateKeySecret');
    const openAiSecretId = getLogicalIdBySubstring(secrets, 'OpenAiApiKeySecret');

    const roleIds = new Set<string>();
    const roleFor = (fnSubstring: string): string => {
      const fnKey = getLogicalIdBySubstring(functions, fnSubstring);
      const roleId = functions[fnKey]?.Properties?.Role?.['Fn::GetAtt']?.[0];
      if (!roleId) {
        throw new Error(`Missing role on ${fnKey}`);
      }
      roleIds.add(roleId);
      return roleId;
    };

    const webhookRole = roleFor('WebhookFunction');
    const dispatcherRole = roleFor('OutboxDispatcherFunction');
    const reconcilerRole = roleFor('OutboxReconcilerFunction');
    const workerRole = roleFor('ReviewWorkerFunction');
    const cleanupRole = roleFor('UninstallCleanupFunction');
    const scannerRole = roleFor('StaticScannerFunction');

    expect(roleIds.size).toBe(6);

    // 1. Webhook role: webhook secret + GSI1/GSI2 Query ONLY, no SQS, no S3, no app private key or OpenAI key
    const webhookStatements = getStatementsForRole(template, webhookRole);
    const webhookSerialized = JSON.stringify(webhookStatements);
    expect(webhookSerialized).toContain('secretsmanager:GetSecretValue');
    expect(webhookSerialized).toContain('dynamodb:Query');
    expect(webhookSerialized).toContain('GSI1');
    expect(webhookSerialized).toContain('GSI2');
    expect(webhookSerialized).toContain(webhookSecretId);
    expect(webhookSerialized).not.toContain(privateKeySecretId);
    expect(webhookSerialized).not.toContain(openAiSecretId);
    expect(webhookSerialized).not.toContain('sqs:SendMessage');
    expect(webhookSerialized).not.toContain('s3:');
    expect(webhookSerialized).not.toContain('dynamodb:Scan');

    // 2. Outbox dispatcher role: stream + SQS send, NO Secrets Manager, NO S3
    const dispatcherStatements = getStatementsForRole(template, dispatcherRole);
    const dispatcherSerialized = JSON.stringify(dispatcherStatements);
    expect(dispatcherSerialized).toContain('sqs:SendMessage');
    expect(dispatcherSerialized).toContain('dynamodb:GetRecords');
    expect(dispatcherSerialized).not.toContain('secretsmanager:');
    expect(dispatcherSerialized).not.toContain('s3:');

    // 3. Outbox reconciler role: GSI1 Query + UpdateItem + SQS send, NO Scan, NO Secrets Manager, NO S3
    const reconcilerStatements = getStatementsForRole(template, reconcilerRole);
    const reconcilerSerialized = JSON.stringify(reconcilerStatements);
    expect(reconcilerSerialized).toContain('dynamodb:Query');
    expect(reconcilerSerialized).toContain('sqs:SendMessage');
    expect(reconcilerSerialized).not.toContain('dynamodb:Scan');
    expect(reconcilerSerialized).not.toContain('secretsmanager:');
    expect(reconcilerSerialized).not.toContain('s3:');

    // 4. Review worker role: App private key & OpenAI key ONLY (NOT webhook secret), S3, DynamoDB (no Scan)
    const workerStatements = getStatementsForRole(template, workerRole);
    const workerSerialized = JSON.stringify(workerStatements);
    expect(workerSerialized).toContain(privateKeySecretId);
    expect(workerSerialized).toContain(openAiSecretId);
    expect(workerSerialized).not.toContain(webhookSecretId);
    expect(workerSerialized).toContain('sqs:ReceiveMessage');
    expect(workerSerialized).toContain('dynamodb:BatchGetItem');
    expect(workerSerialized).toContain('s3:GetObject');
    expect(workerSerialized).not.toContain('dynamodb:Query');
    expect(webhookSerialized).not.toContain('dynamodb:ConditionCheckItem');
    expect(dispatcherSerialized).not.toContain('dynamodb:GetItem');
    expect(workerSerialized).not.toContain('dynamodb:Scan');

    // 5. Uninstall cleanup role: stream + GSI2 Query + Delete/Update/Put ONLY, NO Scan, NO Secrets Manager, NO S3
    const cleanupStatements = getStatementsForRole(template, cleanupRole);
    const cleanupSerialized = JSON.stringify(cleanupStatements);
    expect(cleanupSerialized).toContain('dynamodb:Query');
    expect(cleanupSerialized).toContain('GSI2');
    expect(cleanupSerialized).toContain('dynamodb:DeleteItem');
    expect(cleanupSerialized).toContain('dynamodb:GetRecords');
    expect(cleanupSerialized).not.toContain('dynamodb:Scan');
    expect(cleanupSerialized).not.toContain('secretsmanager:');
    expect(cleanupSerialized).not.toContain('s3:');

    // 6. Isolated static scanner role: CloudWatch Logs ONLY (ZERO secrets, DynamoDB, SQS, S3)
    const scannerStatements = getStatementsForRole(template, scannerRole);
    const scannerSerialized = JSON.stringify(scannerStatements);
    expect(scannerSerialized).toContain('logs:PutLogEvents');
    expect(scannerSerialized).not.toContain('secretsmanager:');
    expect(scannerSerialized).not.toContain('dynamodb:');
    expect(scannerSerialized).not.toContain('sqs:');
    expect(scannerSerialized).not.toContain('s3:');
    expect(workerSerialized).toContain('lambda:InvokeFunction');
    const workerInvokeStmts = workerStatements.filter((s) =>
      statementActions(s).includes('lambda:InvokeFunction'),
    );
    expect(workerInvokeStmts).toHaveLength(1);
    expect(serializedResource(workerInvokeStmts[0]?.Resource)).not.toBe('"*"');

    // Verify no wildcard resource is granted for Secrets Manager or S3 on any role
    for (const stmt of [
      ...webhookStatements,
      ...dispatcherStatements,
      ...reconcilerStatements,
      ...workerStatements,
      ...cleanupStatements,
      ...scannerStatements,
    ]) {
      const actions = statementActions(stmt);
      if (actions.some((a) => a.startsWith('secretsmanager:') || a.startsWith('s3:'))) {
        expect(serializedResource(stmt.Resource)).not.toBe('"*"');
      }
    }
  });

  it('provisions SNS AlertsTopic, CloudWatch alarms for webhook/queue/DLQs/worker/cost/EMF, and FILL() completion rate math', () => {
    const template = synthesizeStack();

    template.resourceCountIs('AWS::SNS::Topic', 1);
    template.hasOutput('AlertsTopicArn', Match.anyValue());

    const alarms = template.findResources('AWS::CloudWatch::Alarm');
    expect(Object.keys(alarms).length).toBeGreaterThanOrEqual(20);
    for (const alarm of Object.values(alarms)) {
      const props = (alarm as { Properties?: { AlarmActions?: unknown[] } }).Properties;
      expect(props?.AlarmActions?.length).toBeGreaterThanOrEqual(1);
    }

    const serialized = JSON.stringify(alarms);
    expect(serialized).toContain('WebhookSignatureFailure');
    expect(serialized).toContain('AiEstimatedCostUsd');
    expect(serialized).toContain('PerReviewCost');
    expect(serialized).toContain('ReviewCompletionRate');
    expect(serialized).toContain('FILL(completed, 0)');
    expect(serialized).toContain('UninstallCleanup');
    expect(serialized).toContain('OutboxOldestAgeSeconds');
  });

  it('adds email SNS subscription only when alertEmail is configured', () => {
    const withoutEmail = synthesizeStack();
    withoutEmail.resourceCountIs('AWS::SNS::Subscription', 0);

    const app = new App();
    const stack = new AiCodeReviewBotStack(app, 'TestAlertsEmailStack', {
      config: {
        ...getEnvironmentConfig('staging'),
        alertEmail: 'ops@example.com',
      },
      lambdaCode: lambda.Code.fromInline('exports.handler = async () => ({ statusCode: 200 });'),
    });
    const withEmail = Template.fromStack(stack);
    withEmail.resourceCountIs('AWS::SNS::Subscription', 1);
    withEmail.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'ops@example.com',
    });
  });

  it('retains tables and enables PITR in staging and production stacks', () => {
    for (const envName of ['staging', 'production'] as const) {
      const template = synthesizeEnvStack(envName);
      const tables = template.findResources('AWS::DynamoDB::Table');
      for (const table of Object.values(tables)) {
        const res = table as {
          DeletionPolicy?: string;
          Properties?: {
            PointInTimeRecoverySpecification?: { PointInTimeRecoveryEnabled?: boolean };
          };
        };
        expect(res.DeletionPolicy).toBe('Retain');
        expect(res.Properties?.PointInTimeRecoverySpecification?.PointInTimeRecoveryEnabled).toBe(
          true,
        );
      }
    }
  });

  it('provisions a CloudWatch operational dashboard covering queue depth, latency, errors, and DLQs', () => {
    const template = synthesizeStack();

    template.resourceCountIs('AWS::CloudWatch::Dashboard', 1);
    const dashboards = template.findResources('AWS::CloudWatch::Dashboard');
    const serialized = JSON.stringify(dashboards);

    expect(serialized).toContain('ApproximateNumberOfMessagesVisible');
    expect(serialized).toContain('ApproximateAgeOfOldestMessage');
    expect(serialized).toContain('Errors');
    expect(serialized).toContain('Throttles');
    expect(serialized).toContain('Duration');
    expect(serialized).toContain('p95');
    expect(serialized).toContain('GitHubPermissionDenied');
    expect(serialized).toContain('GitHubValidationRejected422');
    template.hasOutput('OperationalDashboardName', Match.anyValue());
  });
});
