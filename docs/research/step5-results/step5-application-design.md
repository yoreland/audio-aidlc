# Application Design - SaaS CRM System

## Components

### 用户管理模块
- **Responsibility**: 管理用户账号
- **Interfaces**:
  - GET /api/users
  - POST /api/users
  - PUT /api/users/{id}
  - DELETE /api/users/{id}

### 客户管理模块
- **Responsibility**: 管理客户信息
- **Interfaces**:
  - GET /api/customers
  - POST /api/customers
  - PUT /api/customers/{id}
  - DELETE /api/customers/{id}

### 销售管道模块
- **Responsibility**: 跟踪销售管道
- **Interfaces**:
  - GET /api/pipelines
  - POST /api/pipelines
  - PUT /api/pipelines/{id}
  - DELETE /api/pipelines/{id}

### 营销邮件模块
- **Responsibility**: 发送营销邮件
- **Interfaces**:
  - GET /api/emails
  - POST /api/emails
  - PUT /api/emails/{id}
  - DELETE /api/emails/{id}

## Services

### 用户服务
- **Responsibility**: 处理用户相关业务逻辑
- **Endpoints**:
  - GET /api/users
  - POST /api/users
  - PUT /api/users/{id}
  - DELETE /api/users/{id}

### 客户服务
- **Responsibility**: 处理客户相关业务逻辑
- **Endpoints**:
  - GET /api/customers
  - POST /api/customers
  - PUT /api/customers/{id}
  - DELETE /api/customers/{id]

### 销售管道服务
- **Responsibility**: 处理销售管道相关业务逻辑
- **Endpoints**:
  - GET /api/pipelines
  - POST /api/pipelines
  - PUT /api/pipelines/{id}
  - DELETE /api/pipelines/{id]

### 营销邮件服务
- **Responsibility**: 处理营销邮件相关业务逻辑
- **Endpoints**:
  - GET /api/emails
  - POST /api/emails
  - PUT /api/emails/{id}
  - DELETE /api/emails/{id]

## Dependencies

| From | To | Type |
|------|------|------|
| 用户服务 | 数据库 | 读写 |
| 客户服务 | 数据库 | 读写 |
| 销售管道服务 | 数据库 | 读写 |
| 营销邮件服务 | 数据库 | 读写 |

Generated at: 2026-07-26T05:36:04.100Z