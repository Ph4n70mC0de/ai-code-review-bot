import * as cdk from 'aws-cdk-lib';
import { getEnvironmentConfig } from './config/environment.js';
import { AiCodeReviewBotStack } from './stacks/ai-code-review-bot-stack.js';

const app = new cdk.App();
const rawEnv = app.node.tryGetContext('env') as string | undefined;
const envName = rawEnv ?? process.env['APP_ENV'] ?? 'development';
const config = getEnvironmentConfig(envName);

const resolvedRegion =
  process.env['CDK_DEFAULT_REGION'] ?? process.env['AWS_REGION'] ?? config.awsRegion;
const stackEnv: cdk.Environment = {
  region: resolvedRegion,
  ...(process.env['CDK_DEFAULT_ACCOUNT'] ? { account: process.env['CDK_DEFAULT_ACCOUNT'] } : {}),
};

new AiCodeReviewBotStack(app, `AiCodeReviewBot-${config.envName}`, {
  config,
  env: stackEnv,
});
