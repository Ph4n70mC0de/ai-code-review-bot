import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { DynamoEventSource, SqsDlq, SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { type Construct } from 'constructs';
import { type EnvironmentConfig, validateEnvironmentConfig } from '../config/environment.js';

export interface AiCodeReviewBotStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
  readonly lambdaCode?: lambda.Code | undefined;
}

function mapLogRetention(days: 14 | 30 | 90): logs.RetentionDays {
  switch (days) {
    case 14:
      return logs.RetentionDays.TWO_WEEKS;
    case 30:
      return logs.RetentionDays.ONE_MONTH;
    case 90:
      return logs.RetentionDays.THREE_MONTHS;
  }
}

function createLambdaRole(
  scope: Construct,
  id: string,
  description: string,
  logGroup: logs.ILogGroup,
): iam.Role {
  const role = new iam.Role(scope, id, {
    assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    description,
  });

  role.addToPolicy(
    new iam.PolicyStatement({
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      resources: [`${logGroup.logGroupArn}:*`],
    }),
  );

  return role;
}

export class AiCodeReviewBotStack extends cdk.Stack {
  public readonly webhookApi: apigwv2.HttpApi;
  public readonly reviewJobsTable: dynamodb.Table;
  public readonly reviewQueue: sqs.Queue;
  public readonly reviewDlq: sqs.Queue;
  public readonly outboxStreamDlq: sqs.Queue;
  public readonly artifactsBucket: s3.Bucket | undefined;
  public readonly alertsTopic: sns.Topic;
  public readonly operationalDashboard: cloudwatch.Dashboard;

  constructor(scope: Construct, id: string, props: AiCodeReviewBotStackProps) {
    super(scope, id, props);

    const config = validateEnvironmentConfig(props.config);
    const removalPolicy =
      config.removalPolicy === 'destroy' ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN;
    const logRetention = mapLogRetention(config.logRetentionDays);

    const resolveLambdaCode = (name: string): lambda.Code =>
      props.lambdaCode ??
      lambda.Code.fromAsset(path.resolve(import.meta.dirname, '..', '..', 'dist', 'lambda', name));

    // Customer-managed KMS key with automatic rotation for DynamoDB, SQS, Secrets Manager, and S3
    const encryptionKey = new kms.Key(this, 'DataEncryptionKey', {
      description: `AI Code Review Bot data encryption key (${config.envName})`,
      enableKeyRotation: true,
      removalPolicy,
    });

    // Secrets Manager entries (actual secret values must be populated/rotated out-of-band)
    const githubWebhookSecret = new secretsmanager.Secret(this, 'GithubWebhookSecret', {
      description: 'GitHub App webhook HMAC SHA-256 secret',
      encryptionKey,
      removalPolicy,
    });

    const githubAppPrivateKeySecret = new secretsmanager.Secret(this, 'GithubAppPrivateKeySecret', {
      description: 'GitHub App PEM private key and App ID configuration',
      encryptionKey,
      removalPolicy,
    });

    const openAiApiKeySecret = new secretsmanager.Secret(this, 'OpenAiApiKeySecret', {
      description: 'OpenAI API key for AI ReviewProvider',
      encryptionKey,
      removalPolicy,
    });

    // DynamoDB single-table store for deliveries, jobs, outbox items, installations, and publications
    this.reviewJobsTable = new dynamodb.Table(this, 'ReviewJobsTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
      timeToLiveAttribute: 'ttl',
      encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey,
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: config.pointInTimeRecovery,
      },
      removalPolicy,
    });

    this.reviewJobsTable.addGlobalSecondaryIndex({
      indexName: 'GSI1',
      partitionKey: { name: 'gsi1pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'gsi1sk', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    this.reviewJobsTable.addGlobalSecondaryIndex({
      indexName: 'GSI2',
      partitionKey: { name: 'gsi2pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'gsi2sk', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // Dead-letter queues and primary review SQS queue
    this.reviewDlq = new sqs.Queue(this, 'ReviewDeadLetterQueue', {
      encryption: sqs.QueueEncryption.KMS,
      encryptionMasterKey: encryptionKey,
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(14),
      removalPolicy,
    });

    this.outboxStreamDlq = new sqs.Queue(this, 'OutboxStreamDeadLetterQueue', {
      encryption: sqs.QueueEncryption.KMS,
      encryptionMasterKey: encryptionKey,
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(14),
      removalPolicy,
    });

    this.reviewQueue = new sqs.Queue(this, 'ReviewQueue', {
      encryption: sqs.QueueEncryption.KMS,
      encryptionMasterKey: encryptionKey,
      enforceSSL: true,
      visibilityTimeout: cdk.Duration.seconds(config.sqsVisibilityTimeoutSeconds),
      retentionPeriod: cdk.Duration.days(4),
      deadLetterQueue: {
        queue: this.reviewDlq,
        maxReceiveCount: config.sqsMaxReceiveCount,
      },
      removalPolicy,
    });

    // Optional short-lived encrypted artifacts bucket (24-hour expiration)
    if (config.enableArtifactsBucket) {
      this.artifactsBucket = new s3.Bucket(this, 'ArtifactsBucket', {
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        enforceSSL: true,
        encryption: s3.BucketEncryption.KMS,
        encryptionKey,
        lifecycleRules: [
          {
            id: 'ExpireTemporaryArtifactsAfter24Hours',
            enabled: true,
            expiration: cdk.Duration.days(1),
          },
        ],
        removalPolicy,
      });
    }

    // Explicit CloudWatch LogGroups for each Lambda and API Gateway access logs
    const webhookLogGroup = new logs.LogGroup(this, 'WebhookLogGroup', {
      retention: logRetention,
      removalPolicy,
    });
    const outboxDispatcherLogGroup = new logs.LogGroup(this, 'OutboxDispatcherLogGroup', {
      retention: logRetention,
      removalPolicy,
    });
    const outboxReconcilerLogGroup = new logs.LogGroup(this, 'OutboxReconcilerLogGroup', {
      retention: logRetention,
      removalPolicy,
    });
    const reviewWorkerLogGroup = new logs.LogGroup(this, 'ReviewWorkerLogGroup', {
      retention: logRetention,
      removalPolicy,
    });
    const uninstallCleanupLogGroup = new logs.LogGroup(this, 'UninstallCleanupLogGroup', {
      retention: logRetention,
      removalPolicy,
    });
    const staticScannerLogGroup = new logs.LogGroup(this, 'StaticScannerLogGroup', {
      retention: logRetention,
      removalPolicy,
    });
    const apiAccessLogGroup = new logs.LogGroup(this, 'WebhookApiAccessLogGroup', {
      retention: logRetention,
      removalPolicy,
    });

    // 1. Webhook Lambda + isolated IAM role (webhook secret + transactional DynamoDB writes only)
    const webhookRole = createLambdaRole(
      this,
      'WebhookLambdaRole',
      'Least-privilege role for GitHub webhook ingress Lambda',
      webhookLogGroup,
    );
    webhookRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [githubWebhookSecret.secretArn],
      }),
    );
    webhookRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
        resources: [this.reviewJobsTable.tableArn],
      }),
    );
    webhookRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:Query'],
        resources: [
          `${this.reviewJobsTable.tableArn}/index/GSI1`,
          `${this.reviewJobsTable.tableArn}/index/GSI2`,
        ],
      }),
    );
    webhookRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey*'],
        resources: [encryptionKey.keyArn],
      }),
    );

    const webhookFunction = new lambda.Function(this, 'WebhookFunction', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: resolveLambdaCode('webhook'),
      role: webhookRole,
      logGroup: webhookLogGroup,
      tracing: lambda.Tracing.ACTIVE,
      timeout: cdk.Duration.seconds(config.webhookLambdaTimeoutSeconds),
      memorySize: 256,
      environment: {
        APP_ENV: config.envName,
        LOG_LEVEL: 'info',
        TABLE_NAME: this.reviewJobsTable.tableName,
        GITHUB_WEBHOOK_SECRET_ARN: githubWebhookSecret.secretArn,
      },
    });

    // 2. Outbox Dispatcher Lambda + isolated IAM role (stream read + SQS send + table update; NO secrets, NO S3)
    const outboxDispatcherRole = createLambdaRole(
      this,
      'OutboxDispatcherLambdaRole',
      'Least-privilege role for DynamoDB Stream outbox dispatcher Lambda',
      outboxDispatcherLogGroup,
    );
    this.reviewJobsTable.grantStreamRead(outboxDispatcherRole);
    outboxDispatcherRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:UpdateItem'],
        resources: [this.reviewJobsTable.tableArn],
      }),
    );
    outboxDispatcherRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['sqs:SendMessage'],
        resources: [this.reviewQueue.queueArn, this.outboxStreamDlq.queueArn],
      }),
    );
    outboxDispatcherRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey*'],
        resources: [encryptionKey.keyArn],
      }),
    );

    const outboxDispatcherFunction = new lambda.Function(this, 'OutboxDispatcherFunction', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: resolveLambdaCode('outbox-dispatcher'),
      role: outboxDispatcherRole,
      logGroup: outboxDispatcherLogGroup,
      tracing: lambda.Tracing.ACTIVE,
      timeout: cdk.Duration.seconds(config.outboxDispatcherTimeoutSeconds),
      memorySize: 256,
      environment: {
        APP_ENV: config.envName,
        LOG_LEVEL: 'info',
        TABLE_NAME: this.reviewJobsTable.tableName,
        REVIEW_QUEUE_URL: this.reviewQueue.queueUrl,
      },
    });

    outboxDispatcherFunction.addEventSource(
      new DynamoEventSource(this.reviewJobsTable as dynamodb.ITable, {
        startingPosition: lambda.StartingPosition.TRIM_HORIZON,
        batchSize: 10,
        reportBatchItemFailures: true,
        bisectBatchOnError: true,
        retryAttempts: 3,
        onFailure: new SqsDlq(this.outboxStreamDlq),
        filters: [
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.isEqual('INSERT') as unknown,
            dynamodb: {
              NewImage: {
                entityType: {
                  S: lambda.FilterRule.isEqual('OUTBOX') as unknown,
                },
              },
            },
          }),
        ],
      }),
    );

    // 3. Outbox Reconciler Lambda + isolated IAM role (GSI1 Query + UpdateItem + SQS send; NO Scan, NO secrets)
    const outboxReconcilerRole = createLambdaRole(
      this,
      'OutboxReconcilerLambdaRole',
      'Least-privilege role for scheduled outbox reconciler Lambda',
      outboxReconcilerLogGroup,
    );
    outboxReconcilerRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:Query'],
        resources: [`${this.reviewJobsTable.tableArn}/index/GSI1`],
      }),
    );
    outboxReconcilerRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:UpdateItem'],
        resources: [this.reviewJobsTable.tableArn],
      }),
    );
    outboxReconcilerRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['sqs:SendMessage'],
        resources: [this.reviewQueue.queueArn],
      }),
    );
    outboxReconcilerRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey*'],
        resources: [encryptionKey.keyArn],
      }),
    );

    const outboxReconcilerFunction = new lambda.Function(this, 'OutboxReconcilerFunction', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: resolveLambdaCode('outbox-reconciler'),
      role: outboxReconcilerRole,
      logGroup: outboxReconcilerLogGroup,
      tracing: lambda.Tracing.ACTIVE,
      timeout: cdk.Duration.seconds(config.outboxReconcilerTimeoutSeconds),
      memorySize: 256,
      environment: {
        APP_ENV: config.envName,
        LOG_LEVEL: 'info',
        TABLE_NAME: this.reviewJobsTable.tableName,
        REVIEW_QUEUE_URL: this.reviewQueue.queueUrl,
      },
    });

    new events.Rule(this, 'OutboxReconcilerSchedule', {
      schedule: events.Schedule.rate(cdk.Duration.minutes(config.outboxReconcileScheduleMinutes)),
      targets: [new targets.LambdaFunction(outboxReconcilerFunction)],
    });

    // 3b. Isolated credential-free Static Scanner Lambda (CloudWatch Logs ONLY — NO secrets, DynamoDB, SQS, S3, or KMS)
    const staticScannerRole = createLambdaRole(
      this,
      'StaticScannerLambdaRole',
      'Zero-credential least-privilege role for isolated static scanner Lambda',
      staticScannerLogGroup,
    );

    const staticScannerFunction = new lambda.Function(this, 'StaticScannerFunction', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: resolveLambdaCode('static-scanner'),
      role: staticScannerRole,
      logGroup: staticScannerLogGroup,
      tracing: lambda.Tracing.ACTIVE,
      timeout: cdk.Duration.seconds(30),
      memorySize: 512,
      environment: {
        APP_ENV: config.envName,
        LOG_LEVEL: 'info',
      },
    });

    // 4. Review Worker Lambda + isolated IAM role (SQS consume, DynamoDB Get/BatchGet/Put/Update, App private key & OpenAI key ONLY, optional S3)
    const reviewWorkerRole = createLambdaRole(
      this,
      'ReviewWorkerLambdaRole',
      'Least-privilege role for SQS pull-request review worker Lambda',
      reviewWorkerLogGroup,
    );
    reviewWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          'sqs:ReceiveMessage',
          'sqs:DeleteMessage',
          'sqs:GetQueueAttributes',
          'sqs:ChangeMessageVisibility',
        ],
        resources: [this.reviewQueue.queueArn],
      }),
    );
    reviewWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          'dynamodb:GetItem',
          'dynamodb:BatchGetItem',
          'dynamodb:PutItem',
          'dynamodb:UpdateItem',
        ],
        resources: [this.reviewJobsTable.tableArn],
      }),
    );
    reviewWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [githubAppPrivateKeySecret.secretArn, openAiApiKeySecret.secretArn],
      }),
    );
    if (this.artifactsBucket) {
      reviewWorkerRole.addToPolicy(
        new iam.PolicyStatement({
          actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
          resources: [`${this.artifactsBucket.bucketArn}/*`],
        }),
      );
    }
    reviewWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['lambda:InvokeFunction'],
        resources: [staticScannerFunction.functionArn],
      }),
    );
    reviewWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey*'],
        resources: [encryptionKey.keyArn],
      }),
    );

    const workerEnvironment: Record<string, string> = {
      APP_ENV: config.envName,
      LOG_LEVEL: 'info',
      TABLE_NAME: this.reviewJobsTable.tableName,
      REVIEW_QUEUE_URL: this.reviewQueue.queueUrl,
      SCANNER_FUNCTION_NAME: staticScannerFunction.functionName,
      GITHUB_APP_PRIVATE_KEY_SECRET_ARN: githubAppPrivateKeySecret.secretArn,
      OPENAI_API_KEY_SECRET_ARN: openAiApiKeySecret.secretArn,
      OPENAI_MODEL: config.openaiModel,
      ENABLE_AI_ANALYSIS: 'true',
      ENABLE_INLINE_PUBLICATION: 'true',
      ENABLE_IN_PROGRESS_CHECK_RUN: 'true',
      MAX_COST_PER_REVIEW_USD: '0.05',
      MAX_WEEKLY_BUDGET_USD: '150',
      MAX_INSTALLATION_WEEKLY_BUDGET_USD: '25',
      MAX_REVIEWS_PER_INSTALLATION_PER_HOUR: '30',
      MAX_MODEL_CALLS_PER_REVIEW: '3',
    };
    if (this.artifactsBucket) {
      workerEnvironment['ARTIFACTS_BUCKET_NAME'] = this.artifactsBucket.bucketName;
    }

    const reviewWorkerFunction = new lambda.Function(this, 'ReviewWorkerFunction', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: resolveLambdaCode('review-worker'),
      role: reviewWorkerRole,
      logGroup: reviewWorkerLogGroup,
      tracing: lambda.Tracing.ACTIVE,
      timeout: cdk.Duration.seconds(config.workerLambdaTimeoutSeconds),
      memorySize: 1024,
      environment: workerEnvironment,
    });

    reviewWorkerFunction.addEventSource(
      new SqsEventSource(this.reviewQueue, {
        batchSize: config.workerBatchSize,
        reportBatchItemFailures: true,
        maxConcurrency: config.workerMaxConcurrency,
      }),
    );

    // 5. Uninstall Cleanup Lambda + isolated IAM role (stream + GSI2 Query + Delete/Update/Put ONLY; NO Scan, NO secrets, NO S3)
    const uninstallCleanupRole = createLambdaRole(
      this,
      'UninstallCleanupLambdaRole',
      'Least-privilege role for DynamoDB Stream installation deletion cleanup Lambda',
      uninstallCleanupLogGroup,
    );
    this.reviewJobsTable.grantStreamRead(uninstallCleanupRole);
    uninstallCleanupRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:Query'],
        resources: [`${this.reviewJobsTable.tableArn}/index/GSI2`],
      }),
    );
    uninstallCleanupRole.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:UpdateItem',
          'dynamodb:DeleteItem',
        ],
        resources: [this.reviewJobsTable.tableArn],
      }),
    );
    uninstallCleanupRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['sqs:SendMessage'],
        resources: [this.outboxStreamDlq.queueArn],
      }),
    );
    uninstallCleanupRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey*'],
        resources: [encryptionKey.keyArn],
      }),
    );

    const uninstallCleanupFunction = new lambda.Function(this, 'UninstallCleanupFunction', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: resolveLambdaCode('uninstall-cleanup'),
      role: uninstallCleanupRole,
      logGroup: uninstallCleanupLogGroup,
      tracing: lambda.Tracing.ACTIVE,
      timeout: cdk.Duration.seconds(60),
      memorySize: 256,
      environment: {
        APP_ENV: config.envName,
        LOG_LEVEL: 'info',
        TABLE_NAME: this.reviewJobsTable.tableName,
      },
    });

    uninstallCleanupFunction.addEventSource(
      new DynamoEventSource(this.reviewJobsTable as dynamodb.ITable, {
        startingPosition: lambda.StartingPosition.TRIM_HORIZON,
        batchSize: 5,
        reportBatchItemFailures: true,
        bisectBatchOnError: true,
        retryAttempts: 3,
        onFailure: new SqsDlq(this.outboxStreamDlq),
        filters: [
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.or('INSERT', 'MODIFY') as unknown,
            dynamodb: {
              NewImage: {
                entityType: {
                  S: lambda.FilterRule.isEqual('INSTALLATION') as unknown,
                },
                status: {
                  S: lambda.FilterRule.isEqual('deleted') as unknown,
                },
              },
            },
          }),
        ],
      }),
    );

    // Public API Gateway HTTP API exposing only POST /webhooks/github and GET /health
    this.webhookApi = new apigwv2.HttpApi(this, 'WebhookHttpApi', {
      createDefaultStage: false,
      description: `AI Code Review Bot webhook API (${config.envName})`,
    });

    new apigwv2.HttpStage(this, 'WebhookDefaultStage', {
      httpApi: this.webhookApi,
      autoDeploy: true,
      throttle: {
        rateLimit: config.apiThrottleRateLimit,
        burstLimit: config.apiThrottleBurstLimit,
      },
      accessLogSettings: {
        destination: new apigwv2.LogGroupLogDestination(apiAccessLogGroup),
      },
    });

    const webhookIntegration = new HttpLambdaIntegration('WebhookIntegration', webhookFunction);
    this.webhookApi.addRoutes({
      path: '/webhooks/github',
      methods: [apigwv2.HttpMethod.POST],
      integration: webhookIntegration,
    });
    this.webhookApi.addRoutes({
      path: '/health',
      methods: [apigwv2.HttpMethod.GET],
      integration: webhookIntegration,
    });

    // SNS Alerting Topic for all operational, security, and cost alarms (Section 18.3)
    this.alertsTopic = new sns.Topic(this, 'AlertsTopic', {
      displayName: `AI Code Review Bot (${config.envName}) Alerts`,
      masterKey: encryptionKey,
    });
    if (config.alertEmail) {
      this.alertsTopic.addSubscription(new snsSubscriptions.EmailSubscription(config.alertEmail));
    }
    const snsAlarmAction = new cloudwatchActions.SnsAction(this.alertsTopic);

    const alarms: cloudwatch.Alarm[] = [];

    // Core CloudWatch Alarms (Section 18.3)
    alarms.push(
      new cloudwatch.Alarm(this, 'WebhookErrorsAlarm', {
        metric: webhookFunction.metricErrors({ period: cdk.Duration.minutes(5) }),
        threshold: 5,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'Webhook ingress Lambda errors exceeded threshold',
      }),
      new cloudwatch.Alarm(this, 'WebhookThrottlesAlarm', {
        metric: webhookFunction.metricThrottles({ period: cdk.Duration.minutes(5) }),
        threshold: 1,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'Webhook ingress Lambda throttled',
      }),
      new cloudwatch.Alarm(this, 'ReviewQueueAgeAlarm', {
        metric: this.reviewQueue.metricApproximateAgeOfOldestMessage({
          period: cdk.Duration.minutes(1),
        }),
        threshold: config.queueAgeAlarmSeconds,
        evaluationPeriods: 2,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'Review queue oldest message age exceeded SLA threshold',
      }),
      new cloudwatch.Alarm(this, 'ReviewDlqNotEmptyAlarm', {
        metric: this.reviewDlq.metricApproximateNumberOfMessagesVisible({
          period: cdk.Duration.minutes(1),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'Review dead-letter queue contains failed jobs',
      }),
      new cloudwatch.Alarm(this, 'OutboxStreamDlqNotEmptyAlarm', {
        metric: this.outboxStreamDlq.metricApproximateNumberOfMessagesVisible({
          period: cdk.Duration.minutes(1),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'Outbox stream dead-letter queue contains failed records',
      }),
      new cloudwatch.Alarm(this, 'WorkerErrorsAlarm', {
        metric: reviewWorkerFunction.metricErrors({ period: cdk.Duration.minutes(5) }),
        threshold: 5,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'Review worker Lambda errors exceeded threshold',
      }),
      new cloudwatch.Alarm(this, 'WorkerThrottlesAlarm', {
        metric: reviewWorkerFunction.metricThrottles({ period: cdk.Duration.minutes(5) }),
        threshold: 1,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'Review worker Lambda throttled',
      }),
      new cloudwatch.Alarm(this, 'OutboxDispatcherErrorsAlarm', {
        metric: outboxDispatcherFunction.metricErrors({ period: cdk.Duration.minutes(5) }),
        threshold: 3,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'Outbox dispatcher Lambda errors exceeded threshold',
      }),
      new cloudwatch.Alarm(this, 'OutboxReconcilerErrorsAlarm', {
        metric: outboxReconcilerFunction.metricErrors({ period: cdk.Duration.minutes(5) }),
        threshold: 3,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'Outbox reconciler Lambda errors exceeded threshold',
      }),
      new cloudwatch.Alarm(this, 'UninstallCleanupErrorsAlarm', {
        metric: uninstallCleanupFunction.metricErrors({ period: cdk.Duration.minutes(5) }),
        threshold: 1,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'Uninstall cleanup Lambda errors exceeded threshold',
      }),
      new cloudwatch.Alarm(this, 'StaticScannerErrorsAlarm', {
        metric: staticScannerFunction.metricErrors({ period: cdk.Duration.minutes(5) }),
        threshold: 5,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'Isolated static scanner Lambda errors exceeded threshold',
      }),
    );

    // Application-level EMF custom metric alarms (Section 18.3)
    const appMetric = (metricName: string, statistic = 'Sum', periodMinutes = 5) =>
      new cloudwatch.Metric({
        namespace: 'AiCodeReviewBot',
        metricName,
        dimensionsMap: { Environment: config.envName },
        statistic,
        period: cdk.Duration.minutes(periodMinutes),
      });

    alarms.push(
      new cloudwatch.Alarm(this, 'WebhookSignatureFailureAlarm', {
        metric: appMetric('WebhookSignatureFailure'),
        threshold: 10,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'Spike in rejected webhook deliveries with invalid HMAC signatures',
      }),
      new cloudwatch.Alarm(this, 'AiProviderErrorsAlarm', {
        metric: appMetric('AiProviderError'),
        threshold: 5,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'Elevated AI provider errors or invalid outputs',
      }),
      new cloudwatch.Alarm(this, 'AiProviderRateLimitAlarm', {
        metric: appMetric('AiProviderRateLimited'),
        threshold: 5,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'AI provider rate limiting detected',
      }),
      new cloudwatch.Alarm(this, 'GitHubRateLimitAlarm', {
        metric: appMetric('GitHubRateLimited'),
        threshold: 5,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'GitHub API primary or secondary rate limiting detected',
      }),
      new cloudwatch.Alarm(this, 'HighFindingsPerReviewAlarm', {
        metric: appMetric('FindingsPublished', 'Average', 15),
        threshold: 15,
        evaluationPeriods: 2,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'Abnormally high average findings published per review',
      }),
      new cloudwatch.Alarm(this, 'OutboxDeadLetteredAlarm', {
        metric: appMetric('OutboxDeadLettered'),
        threshold: 1,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'Outbox reconciler dead-lettered a poison item after max attempts',
      }),
      new cloudwatch.Alarm(this, 'OutboxPendingAgeAlarm', {
        metric: appMetric('OutboxOldestAgeSeconds', 'Maximum', 5),
        threshold: 300,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'Oldest pending outbox item exceeded 5-minute dispatch SLA',
      }),
      new cloudwatch.Alarm(this, 'PerReviewCostAlarm', {
        metric: appMetric('AiEstimatedCostUsd', 'Maximum', 15),
        threshold: 0.05,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'Single PR AI review estimated cost exceeded $0.05 threshold',
      }),
      new cloudwatch.Alarm(this, 'DailySpendWarningAlarm', {
        metric: appMetric('AiEstimatedCostUsd', 'Sum', 1440),
        threshold: 25,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'Daily AI estimated spend exceeded $25 warning threshold',
      }),
      new cloudwatch.Alarm(this, 'WeeklySpendAlarm', {
        metric: appMetric('AiEstimatedCostUsd', 'Sum', 1440),
        threshold: 21,
        evaluationPeriods: 7,
        datapointsToAlarm: 5,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription:
          'Sustained daily AI estimated spend trending toward the $150 weekly budget ceiling',
      }),
      new cloudwatch.Alarm(this, 'ReviewCompletionRateAlarm', {
        metric: new cloudwatch.MathExpression({
          expression:
            'IF((FILL(completed, 0) + FILL(partial, 0) + FILL(failed, 0)) > 0, ((FILL(completed, 0) + FILL(partial, 0)) / (FILL(completed, 0) + FILL(partial, 0) + FILL(failed, 0))) * 100, 100)',
          usingMetrics: {
            completed: appMetric('ReviewJobCompleted', 'Sum', 15),
            partial: appMetric('ReviewJobPartial', 'Sum', 15),
            failed: appMetric('ReviewJobFailedPermanent', 'Sum', 15),
          },
          period: cdk.Duration.minutes(15),
        }),
        comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
        threshold: 90,
        evaluationPeriods: 2,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription:
          'Review completion rate fell below 90% over two consecutive 15-minute periods',
      }),
    );

    for (const alarm of alarms) {
      alarm.addAlarmAction(snsAlarmAction);
    }

    // CloudWatch Operational Dashboard (Section 18.2)
    this.operationalDashboard = new cloudwatch.Dashboard(this, 'OperationalDashboard', {
      dashboardName: `AiCodeReviewBot-${config.envName}-Operations`,
    });

    this.operationalDashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'SQS Review Queue Depth & Backlog Age',
        width: 12,
        left: [
          this.reviewQueue.metricApproximateNumberOfMessagesVisible({
            label: 'Visible Messages',
            period: cdk.Duration.minutes(1),
          }),
          this.reviewQueue.metricApproximateNumberOfMessagesNotVisible({
            label: 'In-Flight Messages',
            period: cdk.Duration.minutes(1),
          }),
        ],
        right: [
          this.reviewQueue.metricApproximateAgeOfOldestMessage({
            label: 'Oldest Message Age (s)',
            period: cdk.Duration.minutes(1),
          }),
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'Dead-Letter Queue Accumulation',
        width: 12,
        left: [
          this.reviewDlq.metricApproximateNumberOfMessagesVisible({
            label: 'Review DLQ Messages',
            period: cdk.Duration.minutes(1),
          }),
          this.outboxStreamDlq.metricApproximateNumberOfMessagesVisible({
            label: 'Outbox Stream DLQ Messages',
            period: cdk.Duration.minutes(1),
          }),
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'Lambda Errors & Throttles',
        width: 12,
        left: [
          webhookFunction.metricErrors({
            label: 'Webhook Errors',
            period: cdk.Duration.minutes(5),
          }),
          outboxDispatcherFunction.metricErrors({
            label: 'Outbox Dispatcher Errors',
            period: cdk.Duration.minutes(5),
          }),
          outboxReconcilerFunction.metricErrors({
            label: 'Outbox Reconciler Errors',
            period: cdk.Duration.minutes(5),
          }),
          reviewWorkerFunction.metricErrors({
            label: 'Review Worker Errors',
            period: cdk.Duration.minutes(5),
          }),
          uninstallCleanupFunction.metricErrors({
            label: 'Uninstall Cleanup Errors',
            period: cdk.Duration.minutes(5),
          }),
          staticScannerFunction.metricErrors({
            label: 'Static Scanner Errors',
            period: cdk.Duration.minutes(5),
          }),
        ],
        right: [
          webhookFunction.metricThrottles({
            label: 'Webhook Throttles',
            period: cdk.Duration.minutes(5),
          }),
          reviewWorkerFunction.metricThrottles({
            label: 'Review Worker Throttles',
            period: cdk.Duration.minutes(5),
          }),
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'Processing Latency (Duration p50 / p95)',
        width: 12,
        left: [
          reviewWorkerFunction.metricDuration({
            label: 'Review Worker p50',
            statistic: 'p50',
            period: cdk.Duration.minutes(5),
          }),
          reviewWorkerFunction.metricDuration({
            label: 'Review Worker p95',
            statistic: 'p95',
            period: cdk.Duration.minutes(5),
          }),
        ],
        right: [
          webhookFunction.metricDuration({
            label: 'Webhook p50',
            statistic: 'p50',
            period: cdk.Duration.minutes(5),
          }),
          webhookFunction.metricDuration({
            label: 'Webhook p95',
            statistic: 'p95',
            period: cdk.Duration.minutes(5),
          }),
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'API Gateway Ingress Traffic & Errors',
        width: 12,
        left: [
          this.webhookApi.metricCount({
            label: 'Webhook Requests',
            period: cdk.Duration.minutes(5),
          }),
          this.webhookApi.metricClientError({
            label: '4xx Responses',
            period: cdk.Duration.minutes(5),
          }),
          this.webhookApi.metricServerError({
            label: '5xx Responses',
            period: cdk.Duration.minutes(5),
          }),
        ],
        right: [
          this.webhookApi.metricLatency({
            label: 'API Latency p95',
            statistic: 'p95',
            period: cdk.Duration.minutes(5),
          }),
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'Lambda Invocations',
        width: 12,
        left: [
          webhookFunction.metricInvocations({
            label: 'Webhook Invocations',
            period: cdk.Duration.minutes(5),
          }),
          outboxDispatcherFunction.metricInvocations({
            label: 'Outbox Dispatcher Invocations',
            period: cdk.Duration.minutes(5),
          }),
          outboxReconcilerFunction.metricInvocations({
            label: 'Outbox Reconciler Invocations',
            period: cdk.Duration.minutes(5),
          }),
          reviewWorkerFunction.metricInvocations({
            label: 'Review Worker Invocations',
            period: cdk.Duration.minutes(5),
          }),
          uninstallCleanupFunction.metricInvocations({
            label: 'Uninstall Cleanup Invocations',
            period: cdk.Duration.minutes(5),
          }),
          staticScannerFunction.metricInvocations({
            label: 'Static Scanner Invocations',
            period: cdk.Duration.minutes(5),
          }),
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'Application Outcomes & Spend (EMF)',
        width: 12,
        left: [
          appMetric('WebhookAccepted', 'Sum', 5),
          appMetric('WebhookDuplicate', 'Sum', 5),
          appMetric('WebhookSignatureFailure', 'Sum', 5),
          appMetric('ReviewJobCompleted', 'Sum', 5),
          appMetric('ReviewJobPartial', 'Sum', 5),
          appMetric('ReviewJobFailedPermanent', 'Sum', 5),
        ],
        right: [appMetric('AiEstimatedCostUsd', 'Sum', 60)],
      }),
      new cloudwatch.GraphWidget({
        title: 'Review Throughput, Provider Health & Noise (EMF)',
        width: 12,
        left: [
          appMetric('UniquePrReviewed', 'Sum', 60),
          appMetric('RevisionJobCompleted', 'Sum', 60),
          appMetric('ReviewJobSkipped', 'Sum', 15),
          appMetric('ReviewJobCancelled', 'Sum', 15),
          appMetric('ReviewJobSuperseded', 'Sum', 15),
          appMetric('AiProviderError', 'Sum', 5),
          appMetric('AiProviderRateLimited', 'Sum', 5),
          appMetric('GitHubRateLimited', 'Sum', 5),
          appMetric('GitHubPermissionDenied', 'Sum', 5),
          appMetric('GitHubValidationRejected422', 'Sum', 5),
          appMetric('OutboxDeadLettered', 'Sum', 5),
        ],
        right: [
          appMetric('AiTokensTotal', 'Sum', 15),
          appMetric('FindingsPublished', 'Sum', 15),
          appMetric('FindingsInline', 'Sum', 15),
          appMetric('FindingsSuppressed', 'Sum', 15),
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'AI & End-to-End Review Latency (EMF)',
        width: 12,
        left: [appMetric('AiLatencyMs', 'p95', 15), appMetric('ReviewDurationMs', 'p95', 15)],
        right: [appMetric('OutboxOldestAgeSeconds', 'Maximum', 5)],
      }),
    );

    // Stack outputs
    new cdk.CfnOutput(this, 'WebhookApiUrl', {
      value: this.webhookApi.apiEndpoint,
      description: 'Base URL for the GitHub webhook HTTP API',
    });
    new cdk.CfnOutput(this, 'ReviewJobsTableName', {
      value: this.reviewJobsTable.tableName,
    });
    new cdk.CfnOutput(this, 'ReviewQueueUrl', {
      value: this.reviewQueue.queueUrl,
    });
    new cdk.CfnOutput(this, 'ReviewDlqUrl', {
      value: this.reviewDlq.queueUrl,
    });
    new cdk.CfnOutput(this, 'OutboxStreamDlqUrl', {
      value: this.outboxStreamDlq.queueUrl,
    });
    new cdk.CfnOutput(this, 'AlertsTopicArn', {
      value: this.alertsTopic.topicArn,
      description: 'SNS topic ARN receiving all CloudWatch operational, security, and cost alarms',
    });
    new cdk.CfnOutput(this, 'OperationalDashboardName', {
      value: this.operationalDashboard.dashboardName,
      description: 'CloudWatch operational dashboard name for queues, DLQs, and Lambda health',
    });
  }
}
