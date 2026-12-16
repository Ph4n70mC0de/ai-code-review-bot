import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { getEnvironmentConfig } from './config/environment.js';
import { AiCodeReviewBotStack } from './stacks/ai-code-review-bot-stack.js';

const app = new cdk.App();
const rawEnv = app.node.tryGetContext('env') as string | undefined;
const envName = rawEnv ?? process.env['APP_ENV'] ?? 'development';
const config = getEnvironmentConfig(envName);

const stackEnv: cdk.Environment = {
  region: config.awsRegion,
  ...(process.env['CDK_DEFAULT_ACCOUNT'] ? { account: process.env['CDK_DEFAULT_ACCOUNT'] } : {}),
};

new AiCodeReviewBotStack(app, `AiCodeReviewBot-${config.envName}`, {
  config,
  env: stackEnv,
  lambdaCode: lambda.Code.fromAsset(path.resolve(import.meta.dirname, '..', 'dist')),
});
