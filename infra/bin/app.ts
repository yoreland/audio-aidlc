#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { AudioAidlcStack } from '../lib/audio-aidlc-stack.js';

const app = new cdk.App();

new AudioAidlcStack(app, 'AudioAidlcStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION || 'us-east-1',
  },
  description: 'Audio AIDLC - ECS Fargate with CloudFront and internal ALB',
});

app.synth();
