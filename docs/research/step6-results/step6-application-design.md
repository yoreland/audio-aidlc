# SaaS CRM 系统 — 应用设计文档

**文档版本**: v1.0.0
**创建日期**: 2025年
**文档状态**: 正式发布
**遵循标准**: AI-DLC Application Design Standard

---

## 目录

1. [架构概览](#1-架构概览)
2. [组件设计](#2-组件设计)
3. [服务设计](#3-服务设计)
4. [依赖关系矩阵](#4-依赖关系矩阵)
5. [数据流设计](#5-数据流设计)
6. [多租户与数据隔离策略](#6-多租户与数据隔离策略)
7. [基础设施设计](#7-基础设施设计)
8. [非功能性需求实现方案](#8-非功能性需求实现方案)

---

## 1. 架构概览

### 1.1 高层架构模式

本系统采用**微服务架构（Microservices Architecture）**，结合**事件驱动架构（Event-Driven Architecture, EDA）**，实现服务间的松耦合通信。系统以 **API Gateway** 作为统一入口，各微服务独立部署、独立扩展。

```
┌─────────────────────────────────────────────────────────────────────┐
│                          客户端层 (Client Layer)                      │
│              React SPA (Web)  │  Mobile Browser  │  Third-party API  │
└─────────────────────────────┬───────────────────────────────────────┘
                               │ HTTPS
┌─────────────────────────────▼───────────────────────────────────────┐
│                      API Gateway / BFF Layer                         │
│           路由 · 限流 · 认证验证 · SSL 终止 · 请求日志               │
└──────┬──────────┬──────────┬──────────┬──────────┬──────────────────┘
       │          │          │          │          │
┌──────▼───┐ ┌───▼─────┐ ┌──▼──────┐ ┌─▼───────┐ ┌▼─────────────┐
│  Auth    │ │Customer │ │  Sales  │ │Marketing│ │ Notification │
│ Service  │ │ Service │ │Pipeline │ │ Service │ │   Service    │
│          │ │         │ │ Service │ │         │ │              │
└──────┬───┘ └───┬─────┘ └──┬──────┘ └─┬───────┘ └┬─────────────┘
       │         │          │          │           │
       └─────────┴──────────┴──────────┴───────────┘
                               │
              ┌────────────────▼─────────────────┐
              │         消息总线 (Message Bus)      │
              │              RabbitMQ              │
              └────────────────┬─────────────────┘
                               │
┌─────────────────────────────▼───────────────────────────────────────┐
│                          数据层 (Data Layer)                          │
│    PostgreSQL (主库)  │  Redis (缓存)  │  S3-compatible (文件存储)    │
└─────────────────────────────────────────────────────────────────────┘
```

### 1.2 技术栈总览

| 层次 | 技术选型 | 说明 |
|------|---------|------|
| **前端** | React 18 + TypeScript | SPA，支持代码分割与懒加载 |
| **状态管理** | Redux Toolkit + React Query | 服务端状态与客户端状态分离 |
| **UI 组件库** | Ant Design / Tailwind CSS | 企业级UI规范 |
| **API 网关** | Kong / AWS API Gateway | 路由、限流、认证 |
| **后端框架** | Node.js 20 + Express / Fastify | 高性能异步服务 |
| **服务间通信** | REST (同步) + RabbitMQ (异步) | 混合通信模式 |
| **主数据库** | PostgreSQL 15 | 多租户行级隔离 |
| **缓存层** | Redis 7 | 会话缓存、热点数据 |
| **消息队列** | RabbitMQ | 异步事件处理 |
| **文件存储** | MinIO / AWS S3 | 附件、报表文件 |
| **容器化** | Docker + Kubernetes | 服务编排与弹性伸缩 |
| **CI/CD** | GitHub Actions + ArgoCD | GitOps 部署流水线 |
| **监控** | Prometheus + Grafana + ELK | 可观测性三剑客 |

### 1.3 核心设计原则

| 原则 | 说明 | 实施方式 |
|------|------|---------|
| **多租户隔离** | 每个企业客户数据完全隔离 | PostgreSQL Row-Level Security (RLS) + `tenant_id` 列 |
| **最小权限原则** | 服务只拥有必要权限 | RBAC + OAuth2 Scope 细粒度控制 |
| **失败隔离** | 单个服务故障不影响全局 | Circuit Breaker + Bulkhead Pattern |
| **可观测性优先** | 全链路追踪、日志聚合 | OpenTelemetry + Jaeger + ELK Stack |
| **API 版本化** | 向后兼容演进 | URL 路径版本号 `/api/v1/` |
| **幂等设计** | 消息重试安全 | 唯一请求ID + 幂等键 |
| **零信任安全** | 服务间不默认信任 | mTLS + JWT 内部令牌验证 |

---

## 2. 组件设计

### 2.1 前端组件 — CRM Web 应用 (Frontend SPA)

**组件名称**: `crm-frontend`
**技术**: React 18 + TypeScript + Redux Toolkit

#### 职责
1. 提供企业用户完整的 CRM 操作界面，包括客户管理、销售管道可视化看板
2. 处理用户认证流程（登录/登出/Token 刷新/多因素认证）
3. 实现前端多租户上下文切换与租户品牌定制化展示
4. 按需加载各功能模块，优化首屏加载性能

#### 核心模块结构

```
src/
├── modules/
│   ├── auth/           # 认证模块
│   ├── customers/      # 客户管理模块
│   ├── sales-pipeline/ # 销售管道模块（看板视图）
│   ├── marketing/      # 营销活动模块
│   ├── dashboard/      # 数据仪表盘
│   └── settings/       # 租户设置模块
├── shared/
│   ├── components/     # 公共UI组件
│   ├── hooks/          # 自定义 React Hooks
│   ├── api/            # API 客户端封装
│   └── store/          # Redux Store 配置
└── infrastructure/
    ├── auth/           # Token 管理
    └── http/           # Axios 拦截器
```

#### 对外接口（API 调用契约）

```typescript
// API 客户端接口定义
interface CRMApiClient {
  // 认证
  auth: {
    login(credentials: LoginRequest): Promise<AuthTokens>;
    refreshToken(refreshToken: string): Promise<AuthTokens>;
    logout(): Promise<void>;
  };
  // 客户管理
  customers: {
    list(params: CustomerQueryParams): Promise<PagedResponse<Customer>>;
    create(data: CreateCustomerRequest): Promise<Customer>;
    update(id: string, data: UpdateCustomerRequest): Promise<Customer>;
    delete(id: string): Promise<void>;
  };
  // 销售管道
  pipeline: {
    getStages(): Promise<PipelineStage[]>;
    getDeals(params: DealQueryParams): Promise<PagedResponse<Deal>>;
    moveDeal(dealId: string, stageId: string): Promise<Deal>;
  };
}
```

#### 依赖
- API Gateway（所有后端请求统一入口）
- Auth Service（Token 获取与刷新）

#### 关键数据模型（前端视图模型）

```typescript
interface Tenant {
  id: string;
  name: string;
  logoUrl: string;
  primaryColor: string;
  plan: 'starter' | 'professional' | 'enterprise';
}

interface User {
  id: string;
  tenantId: string;
  email: string;
  fullName: string;
  role: 'admin' | 'manager' | 'sales_rep';
  permissions: string[];
}
```

---

### 2.2 API 网关组件 (API Gateway)

**组件名称**: `api-gateway`
**技术**: Kong Gateway 3.x / Node.js 自研 BFF

#### 职责
1. 统一对外暴露所有微服务 API，提供单一入口点，屏蔽内部服务拓扑
2. 执行 JWT Token 验证、租户身份解析，并将 `tenantId`、`userId` 注入请求头
3. 实现全局限流策略（按租户/按用户/按 IP 三级限流）
4. 请求路由、负载均衡、SSL 卸载与跨域（CORS）处理

#### 路由规则配置

```yaml
routes:
  - name: auth-service
    paths: ["/api/v1/auth/*"]
    service: auth-service:3001
    plugins: [rate-limit, request-logging]
    auth_required: false

  - name: customer-service
    paths: ["/api/v1/customers/*"]
    service: customer-service:3002
    plugins: [jwt-auth, tenant-injection, rate-limit]

  - name: pipeline-service
    paths: ["/api/v1/pipeline/*"]
    service: pipeline-service:3003
    plugins: [jwt-auth, tenant-injection, rate-limit]

  - name: marketing-service
    paths: ["/api/v1/marketing/*"]
    service: marketing-service:3004
    plugins: [jwt-auth, tenant-injection, rate-limit]
```

#### 限流策略

| 维度 | Starter 版 | Professional 版 | Enterprise 版 |
|------|-----------|----------------|--------------|
| 每分钟请求数/用户 | 100 | 500 | 2000 |
| 每日 API 调用/租户 | 10,000 | 100,000 | 无限制 |
| 并发连接数/租户 | 10 | 50 | 200 |

#### 依赖
- Auth Service（Token 公钥获取）
- 所有下游微服务

---

### 2.3 认证授权组件 (Authentication & Authorization Service)

**组件名称**: `auth-service`
**技术**: Node.js + Express + PostgreSQL + Redis

#### 职责
1. 处理用户注册、登录、登出及多因素认证（TOTP/SMS）
2. 生成与验证 JWT Access Token（15分钟有效期）和 Refresh Token（30天有效期）
3. 管理基于角色的访问控制（RBAC），维护用户角色与权限矩阵
4. 支持企业级 SSO（SAML 2.0 / OAuth2 / OIDC）集成

#### 公开 API 接口

```typescript
// POST /api/v1/auth/login
interface LoginRequest {
  email: string;
  password: string;
  tenantId: string;
  mfaCode?: string;
}
interface LoginResponse {
  accessToken: string;      // JWT, 15min
  refreshToken: string;     // Opaque, 30days
  expiresIn: number;
  user: UserProfile;
}

// POST /api/v1/auth/refresh
interface RefreshRequest { refreshToken: string; }

// POST /api/v1/auth/logout
// DELETE /api/v1/auth/sessions/{sessionId}

// GET /api/v1/auth/.well-known/jwks.json  (公钥端点)
```

#### 数据模型

```sql
-- 用户表 (行级安全已启用)
CREATE TABLE users (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     UUID NOT NULL REFERENCES tenants(id),
    email         VARCHAR(255) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,        -- bcrypt, cost=12
    full_name     VARCHAR(255) NOT NULL,
    role          VARCHAR(50) NOT NULL,          -- admin/manager/sales_rep
    status        VARCHAR(20) DEFAULT 'active',  -- active/suspended/invited
    mfa_enabled   BOOLEAN DEFAULT false,
    mfa_secret    VARCHAR(255),                  -- 加密存储
    last_login_at TIMESTAMPTZ,
    created_at    TIMESTAMPTZ DEFAULT NOW(),
    updated_at    TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (tenant_id, email)
);

-- 刷新令牌表
CREATE TABLE refresh_tokens (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID NOT NULL REFERENCES users(id),
    tenant_id   UUID NOT NULL,
    token_hash  VARCHAR(255) NOT NULL UNIQUE,   -- SHA-256 Hash
    expires_at  TIMESTAMPTZ NOT NULL,
    revoked     BOOLEAN DEFAULT false,
    created_at  TIMESTAMPTZ DEFAULT NOW()
);

-- 角色权限表
CREATE TABLE role_permissions (
    role        VARCHAR(50) NOT NULL,
    resource    VARCHAR(100) NOT NULL,          -- customers/deals/campaigns
    action      VARCHAR(50) NOT NULL,           -- create/read/update/delete
    PRIMARY KEY (role, resource, action)
);
```

#### 依赖
- PostgreSQL（用户数据持久化）
- Redis（Token 黑名单、会话缓存）

---

### 2.4 客户管理组件 (Customer Service)

**组件名称**: `customer-service`
**技术**: Node.js + Fastify + PostgreSQL + Redis

#### 职责
1. 提供客户（Contact）与公司（Account）的完整 CRUD 生命周期管理
2. 记录并检索客户互动历史（通话记录、邮件往来、会议记录）
3. 支持自定义字段（Custom Fields）配置，满足不同租户个性化需求
4. 发布客户相关领域事件（`customer.created`、`customer.updated`）到消息总线

#### 公开 API 接口

```typescript
// 