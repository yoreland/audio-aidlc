FROM public.ecr.aws/docker/library/python:3.10-slim

# Unbuffered stdout so uvicorn/application logs reach CloudWatch immediately.
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

COPY requirements.txt ./
# uvicorn[standard] is added on top of requirements.txt because the bare uvicorn
# package ships no WebSocket implementation, and /ws is the dashboard's transport.
RUN pip install --no-cache-dir -r requirements.txt "uvicorn[standard]"

COPY main.py agent.py events.py task_store.py ./
COPY dashboard/ ./dashboard/

# Non-loopback bind: required so the ALB health check and CloudFront traffic can
# reach the container. main.py fails closed on every authenticated endpoint unless
# SPEC_WRITER_DASHBOARD_TOKEN is also supplied, which the task definition does.
ENV SPEC_WRITER_HOST=0.0.0.0 \
    SPEC_WRITER_PORT=8080 \
    SPEC_WRITER_TASKS_DIR=/data/tasks

RUN mkdir -p /data/tasks && useradd --uid 10001 --create-home appuser \
    && chown -R appuser:appuser /data /app
USER appuser

EXPOSE 8080

# GET /health is deliberately unauthenticated, so it doubles as the container and
# ALB target-group health probe.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=4).status == 200 else 1)"

CMD ["sh", "-c", "exec uvicorn main:app --host \"$SPEC_WRITER_HOST\" --port \"$SPEC_WRITER_PORT\" --proxy-headers --forwarded-allow-ips '*'"]
