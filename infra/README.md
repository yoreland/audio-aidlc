# Audio AIDLC - AWS CDK Infrastructure

This directory contains the AWS CDK infrastructure code for deploying the Audio AIDLC application.

## Architecture

- **CloudFront** - Public-facing CDN distribution (HTTPS endpoint)
- **ALB (Internal)** - Application Load Balancer accessible only from CloudFront
- **ECS Fargate** - Containerized application running in private subnets
- **ECR** - Docker image registry
- **VPC** - Isolated network with public/private subnets across 2 AZs

## Security

The ALB security group only allows inbound traffic from the AWS-managed CloudFront prefix list (`com.amazonaws.global.cloudfront.origin-facing`). This ensures the application can only be accessed through CloudFront and not by directly hitting the ALB DNS name.

## Prerequisites

- AWS CLI configured with appropriate credentials
- Node.js 22+
- Docker (for building the application image)
- AWS CDK CLI (`npm install -g aws-cdk` or use npx)

## Setup

```bash
cd infra
npm install
```

## Deployment

### 1. Bootstrap CDK (first time only)

```bash
npx cdk bootstrap aws://ACCOUNT_ID/us-east-1
```

### 2. Build and push the Docker image

```bash
# Get the ECR repository URI (after first deploy, or from AWS console)
ECR_URI=$(aws ecr describe-repositories --repository-names audio-aidlc --query 'repositories[0].repositoryUri' --output text)

# Build the image from the project root
cd ..
docker build -t audio-aidlc:latest .

# Tag and push to ECR
aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin $ECR_URI
docker tag audio-aidlc:latest $ECR_URI:latest
docker push $ECR_URI:latest
```

### 3. Deploy the stack

```bash
cd infra
npx cdk deploy
```

### 4. Access the application

After deployment, the CloudFront distribution domain name will be output. Use that URL to access the application:

```
https://<distribution-id>.cloudfront.net
```

## Useful Commands

| Command | Description |
|---------|-------------|
| `npx cdk synth` | Synthesize the CloudFormation template |
| `npx cdk diff` | Compare deployed stack with current state |
| `npx cdk deploy` | Deploy the stack to AWS |
| `npx cdk destroy` | Remove the stack from AWS |

## WebSocket Support

CloudFront is configured with a separate behavior for the `/ws` path that forwards WebSocket upgrade headers (Upgrade, Connection, Sec-WebSocket-Key, Sec-WebSocket-Version, Sec-WebSocket-Protocol, Sec-WebSocket-Extensions, Host). Caching is disabled for all behaviors since this is a dynamic application.

## Task Role Permissions

The ECS task role includes permission for `bedrock:InvokeModelWithBidirectionalStream` on the `amazon.nova-2-sonic-v1:0` foundation model in us-east-1. This allows the application to use AWS Bedrock for real-time audio processing.
