import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cr from 'aws-cdk-lib/custom-resources';
import type { Construct } from 'constructs';

export class AudioAidlcStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // ─── VPC ───────────────────────────────────────────────────────────────────
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 1,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
        {
          cidrMask: 24,
          name: 'Private',
          subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
        },
      ],
    });

    // ─── ECR Repository ────────────────────────────────────────────────────────
    const repository = new ecr.Repository(this, 'Repository', {
      repositoryName: 'audio-aidlc',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });

    // ─── ECS Cluster ───────────────────────────────────────────────────────────
    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc,
      clusterName: 'audio-aidlc-cluster',
    });

    // ─── Task Execution Role ───────────────────────────────────────────────────
    const executionRole = new iam.Role(this, 'TaskExecutionRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AmazonECSTaskExecutionRolePolicy',
        ),
      ],
    });

    // ─── Task Role (with Bedrock permission) ───────────────────────────────────
    const taskRole = new iam.Role(this, 'TaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });

    taskRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['bedrock:InvokeModelWithBidirectionalStream'],
        resources: [
          `arn:aws:bedrock:${cdk.Stack.of(this).region}::foundation-model/amazon.nova-2-sonic-v1:0`,
        ],
      }),
    );

    // ─── Fargate Task Definition ───────────────────────────────────────────────
    const taskDefinition = new ecs.FargateTaskDefinition(
      this,
      'TaskDefinition',
      {
        memoryLimitMiB: 512,
        cpu: 256,
        executionRole,
        taskRole,
      },
    );

    const logGroup = new logs.LogGroup(this, 'LogGroup', {
      logGroupName: '/ecs/audio-aidlc',
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    taskDefinition.addContainer('AppContainer', {
      image: ecs.ContainerImage.fromEcrRepository(repository, 'latest'),
      containerName: 'audio-aidlc',
      portMappings: [
        {
          containerPort: 3001,
          protocol: ecs.Protocol.TCP,
        },
      ],
      healthCheck: {
        command: [
          'CMD-SHELL',
          'node -e "require(\'http\').get(\'http://localhost:3001/health\', r => process.exit(r.statusCode===200?0:1)).on(\'error\',()=>process.exit(1))"',
        ],
        interval: cdk.Duration.seconds(30),
        timeout: cdk.Duration.seconds(5),
        retries: 3,
        startPeriod: cdk.Duration.seconds(60),
      },
      logging: ecs.LogDrivers.awsLogs({
        logGroup,
        streamPrefix: 'ecs',
      }),
      environment: {
        NODE_ENV: 'production',
        PORT: '3001',
      },
    });

    // ─── ALB Security Group ────────────────────────────────────────────────────
    // Look up the CloudFront managed prefix list ID at deploy time
    const prefixListLookup = new cr.AwsCustomResource(
      this,
      'CloudFrontPrefixListLookup',
      {
        onCreate: {
          service: 'EC2',
          action: 'describeManagedPrefixLists',
          parameters: {
            Filters: [
              {
                Name: 'prefix-list-name',
                Values: ['com.amazonaws.global.cloudfront.origin-facing'],
              },
            ],
          },
          physicalResourceId: cr.PhysicalResourceId.of(
            'cloudfront-prefix-list-lookup',
          ),
        },
        onUpdate: {
          service: 'EC2',
          action: 'describeManagedPrefixLists',
          parameters: {
            Filters: [
              {
                Name: 'prefix-list-name',
                Values: ['com.amazonaws.global.cloudfront.origin-facing'],
              },
            ],
          },
          physicalResourceId: cr.PhysicalResourceId.of(
            'cloudfront-prefix-list-lookup',
          ),
        },
        policy: cr.AwsCustomResourcePolicy.fromSdkCalls({
          resources: cr.AwsCustomResourcePolicy.ANY_RESOURCE,
        }),
      },
    );

    const prefixListId = prefixListLookup.getResponseField(
      'PrefixLists.0.PrefixListId',
    );

    const albSecurityGroup = new ec2.SecurityGroup(this, 'AlbSecurityGroup', {
      vpc,
      description:
        'ALB security group - allows inbound only from CloudFront prefix list',
      allowAllOutbound: true,
    });

    albSecurityGroup.addIngressRule(
      ec2.Peer.prefixList(prefixListId),
      ec2.Port.tcp(80),
      'Allow inbound HTTP from CloudFront only',
    );

    // ─── Application Load Balancer (Internet-facing, restricted by SG) ────────
    const alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      vpc,
      internetFacing: true,
      securityGroup: albSecurityGroup,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
    });

    const targetGroup = new elbv2.ApplicationTargetGroup(this, 'TargetGroup', {
      vpc,
      port: 3001,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      healthCheck: {
        path: '/health',
        interval: cdk.Duration.seconds(30),
        timeout: cdk.Duration.seconds(5),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
    });

    alb.addListener('HttpListener', {
      port: 80,
      defaultTargetGroups: [targetGroup],
      open: false, // Do not auto-add 0.0.0.0/0 inbound rule; we use prefix list only
    });

    // ─── ECS Fargate Service ───────────────────────────────────────────────────
    const serviceSecurityGroup = new ec2.SecurityGroup(
      this,
      'ServiceSecurityGroup',
      {
        vpc,
        description: 'ECS Service security group',
        allowAllOutbound: true,
      },
    );

    serviceSecurityGroup.addIngressRule(
      ec2.Peer.securityGroupId(albSecurityGroup.securityGroupId),
      ec2.Port.tcp(3001),
      'Allow inbound from ALB',
    );

    const service = new ecs.FargateService(this, 'Service', {
      cluster,
      taskDefinition,
      desiredCount: 1,
      assignPublicIp: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [serviceSecurityGroup],
    });

    service.attachToApplicationTargetGroup(targetGroup);

    // ─── CloudFront Distribution ───────────────────────────────────────────────
    // Origin: internal ALB over HTTP
    const albOrigin = new origins.HttpOrigin(alb.loadBalancerDnsName, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
      httpPort: 80,
      readTimeout: cdk.Duration.seconds(180),
    });

    // Cache policy: no caching (dynamic application)
    const noCachePolicy = cloudfront.CachePolicy.CACHING_DISABLED;

    // Origin request policy: forward all viewer headers except Host
    // (AllViewerExceptHostHeader is needed so ALB can route correctly)
    const allViewerOriginRequestPolicy =
      cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER;

    // Custom origin request policy for WebSocket path
    // Forwards all viewer headers plus the WebSocket upgrade headers
    const wsOriginRequestPolicy = new cloudfront.OriginRequestPolicy(
      this,
      'WebSocketOriginRequestPolicy',
      {
        originRequestPolicyName: 'AudioAidlc-WebSocket-ORP',
        headerBehavior: cloudfront.OriginRequestHeaderBehavior.allowList(
          'Upgrade',
          'Connection',
          'Sec-WebSocket-Key',
          'Sec-WebSocket-Version',
          'Sec-WebSocket-Protocol',
          'Sec-WebSocket-Extensions',
          'Host',
        ),
        queryStringBehavior:
          cloudfront.OriginRequestQueryStringBehavior.all(),
        cookieBehavior: cloudfront.OriginRequestCookieBehavior.all(),
      },
    );

    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: 'Audio AIDLC - CloudFront Distribution',
      defaultBehavior: {
        origin: albOrigin,
        viewerProtocolPolicy:
          cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: noCachePolicy,
        originRequestPolicy: allViewerOriginRequestPolicy,
      },
      additionalBehaviors: {
        '/ws': {
          origin: albOrigin,
          viewerProtocolPolicy:
            cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: noCachePolicy,
          originRequestPolicy: wsOriginRequestPolicy,
        },
      },
    });

    // ─── CloudFormation Outputs ────────────────────────────────────────────────
    new cdk.CfnOutput(this, 'CloudFrontDomainName', {
      value: distribution.distributionDomainName,
      description: 'CloudFront distribution domain name (public endpoint)',
    });

    new cdk.CfnOutput(this, 'AlbDnsName', {
      value: alb.loadBalancerDnsName,
      description: 'Internet-facing ALB DNS name (restricted to CloudFront via SG)',
    });

    new cdk.CfnOutput(this, 'EcrRepositoryUri', {
      value: repository.repositoryUri,
      description: 'ECR repository URI for pushing Docker images',
    });
  }
}
