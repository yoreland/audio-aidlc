#!/usr/bin/env python3
"""
Provision the DynamoDB table backing the spec-writer task store.

Idempotent: if the table already exists this exits successfully. The table
schema matches dynamo_task_store.py:

    * PARTITION KEY: task_id (String), no sort key
    * BILLING: PAY_PER_REQUEST (on-demand)

Table name comes from SPEC_WRITER_DDB_TABLE (default 'specwriter-tasks') and
region from AWS_REGION / AWS_DEFAULT_REGION (default 'us-east-1').

Usage:
    PYENV_VERSION=3.10.20 AWS_REGION=us-east-1 python scripts/create_ddb_table.py

Equivalent AWS CLI command:
    aws dynamodb create-table \
        --table-name specwriter-tasks \
        --attribute-definitions AttributeName=task_id,AttributeType=S \
        --key-schema AttributeName=task_id,KeyType=HASH \
        --billing-mode PAY_PER_REQUEST \
        --region us-east-1
"""

import os
import sys

# Make the sibling dynamo_task_store module importable when run as a script.
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import dynamo_task_store  # noqa: E402


def main() -> int:
    print(
        f"Creating DynamoDB table '{dynamo_task_store.TABLE_NAME}' "
        f"in region '{dynamo_task_store.REGION}' (PAY_PER_REQUEST, PK=task_id)..."
    )
    dynamo_task_store.create_table()
    print("Table is ready (created or already existed).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
