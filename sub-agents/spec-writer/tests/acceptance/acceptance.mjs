/**
 * Post-deployment acceptance (smoke) test for the deployed spec-writer dashboard.
 *
 * Drives the real production URL through CloudFront with a headless browser and
 * verifies: page load, UI rendering, WebSocket connection, live task updates
 * (a real Bedrock generation), button interactions (查看文档 / 批准), and the
 * absence of console errors and uncaught exceptions.
 *
 * Usage: BASE_URL=... DASHBOARD_TOKEN=... node acceptance.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const BASE_URL = process.env.BASE_URL;
const TOKEN = process.env.DASHBOARD_TOKEN;
const ARTIFACTS = process.env.ARTIFACTS_DIR || path.join(process.cwd(), "artifacts");

if (!BASE_URL || !TOKEN) {
  console.error("BASE_URL and DASHBOARD_TOKEN are required");
  process.exit(2);
}
fs.mkdirSync(ARTIFACTS, { recursive: true });

const checks = [];
const consoleErrors = [];
const pageErrors = [];
const failedRequests = [];

function check(name, ok, detail = "") {
  checks.push({ name, ok, detail });
  console.log(`[${ok ? "ok" : "FAIL"}] ${name}${detail ? " :: " + detail : ""}`);
}

let shotIndex = 0;
async function shot(page, name) {
  shotIndex += 1;
  const file = path.join(ARTIFACTS, `${String(shotIndex).padStart(2, "0")}-${name}.png`);
  await page.screenshot({ path: file, fullPage: true });
  console.log(`      screenshot -> ${file}`);
}

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();

page.on("console", (msg) => {
  if (msg.type() === "error") consoleErrors.push(msg.text());
});
page.on("pageerror", (err) => pageErrors.push(String(err)));
page.on("requestfailed", (req) =>
  failedRequests.push(`${req.method()} ${req.url()} :: ${req.failure()?.errorText}`)
);

const api = context.request;
const authed = { "X-Dashboard-Token": TOKEN, "Content-Type": "application/json" };

try {
  // 1. Page load through CloudFront
  const resp = await page.goto(`${BASE_URL}/dashboard/?token=${encodeURIComponent(TOKEN)}`, {
    waitUntil: "domcontentloaded",
    timeout: 60000,
  });
  check("dashboard page load", resp?.status() === 200, `HTTP ${resp?.status()}`);
  check(
    "served via CloudFront",
    (resp?.headers()["x-cache"] || "").length > 0 || Boolean(resp?.headers()["via"]),
    `x-cache=${resp?.headers()["x-cache"]} via=${resp?.headers()["via"]}`
  );

  // 2. Core UI elements rendered
  await page.waitForSelector("#panel-tasks", { timeout: 20000 });
  const uiIds = [
    "#conn-indicator",
    "#conn-text",
    "#event-counter",
    "#stage-timeline",
    "#task-list",
    "#preview-body",
    "#event-log",
    "#server-info",
  ];
  for (const sel of uiIds) {
    check(`UI element ${sel} rendered`, (await page.locator(sel).count()) === 1);
  }
  const title = await page.title();
  check("document title present", title.trim().length > 0, title);

  // 3. WebSocket connection established (dashboard shows 已连接)
  await page.waitForFunction(
    () => document.querySelector("#conn-text")?.textContent?.includes("已连接"),
    null,
    { timeout: 45000 }
  );
  const connState = await page.locator("#conn-indicator").getAttribute("data-state");
  check("WebSocket connected", connState === "connected", `data-state=${connState}`);
  const serverInfo = await page.locator("#server-info").textContent();
  check("snapshot applied (server info)", /spec-writer/.test(serverInfo || ""), serverInfo?.trim());
  await shot(page, "dashboard-connected");

  // 4. Workflow events reach the stage timeline over the WebSocket
  const sessionId = `acceptance-${Date.now()}`;
  const startResp = await api.post(`${BASE_URL}/events`, {
    headers: authed,
    data: {
      event_type: "session_start",
      stage: "requirements_analysis",
      source: "acceptance-test",
      detail: { session_id: sessionId },
    },
  });
  check("POST /events accepted", startResp.status() === 200, `HTTP ${startResp.status()}`);
  await page.waitForFunction(
    () => (document.querySelectorAll("#stage-timeline li") || []).length > 0,
    null,
    { timeout: 30000 }
  );
  const stageHint = await page.locator("#current-stage-hint").textContent();
  check("stage timeline updated live", !/等待事件/.test(stageHint || ""), stageHint?.trim());

  // 5. Dispatch a real generation task; it must appear via WebSocket and complete
  const taskId = `acceptance-${Date.now()}`;
  const dispatch = await api.post(`${BASE_URL}/tasks`, {
    headers: authed,
    data: {
      task_id: taskId,
      doc_type: "requirements_spec",
      context:
        "Deployment acceptance check. Build a minimal internal tool that lets a 3-person " +
        "support team log customer callbacks and mark them resolved. Keep the answer short.",
    },
  });
  check("POST /tasks dispatched", dispatch.status() === 200, `HTTP ${dispatch.status()}`);

  // The card shows only the first 8 characters of the id, so match on the
  // data attribute the buttons carry instead of the visible text.
  const viewBtn = page.locator(`button[data-view-task="${taskId}"]`);
  await viewBtn.waitFor({ timeout: 60000 });
  check("task card pushed over WebSocket", true, taskId);
  await shot(page, "task-in-progress");

  // 查看文档 stays disabled until the task is completed with a non-empty document.
  // A full requirements spec from Bedrock can take several minutes.
  await page.waitForFunction(
    (id) => {
      const btn = document.querySelector(`button[data-view-task="${id}"]`);
      return btn && !btn.hasAttribute("disabled");
    },
    taskId,
    { timeout: 900000, polling: 2000 }
  );
  check("task reached completed (Bedrock generation succeeded)", true);
  const counterText = await page.locator("#event-counter").textContent();
  check("live event counter advanced", /事件 [1-9]/.test(counterText || ""), counterText?.trim());
  await shot(page, "task-completed");

  // 6. Button interaction: 查看文档 fetches and renders the document
  await viewBtn.click();
  await page.waitForFunction(
    () => (document.querySelector("#preview-body")?.textContent || "").length > 200,
    null,
    { timeout: 45000 }
  );
  const previewLen = await page.evaluate(
    () => (document.querySelector("#preview-body")?.textContent || "").length
  );
  const previewTitle = await page.locator("#preview-title").textContent();
  check("查看文档 renders document", previewLen > 200, `${previewLen} chars, title=${previewTitle?.trim()}`);
  await shot(page, "document-preview");

  // 7. Button interaction: 批准 mutates state and the badge updates over WebSocket
  const approveBtn = page.locator(`button[data-approve-task="${taskId}"]`);
  await approveBtn.waitFor({ timeout: 20000 });
  await approveBtn.click();
  await page.waitForFunction(
    (id) => {
      const marker = document.querySelector(`#task-list .task-id[title="${id}"]`);
      const card = marker && marker.closest(".task-card");
      return Boolean(card && card.querySelector('[data-approval="approved"]'));
    },
    taskId,
    { timeout: 60000, polling: 1000 }
  );
  check("批准 updates approval badge live", true);
  await shot(page, "task-approved");

  // 8. Server side agrees with what the UI showed
  const finalTask = await api.get(`${BASE_URL}/tasks/${taskId}`, { headers: authed });
  const body = await finalTask.json();
  check("GET /tasks/{id} status completed", body.status === "completed", body.status);
  check("GET /tasks/{id} approved", body.approval_status === "approved", body.approval_status);
  check("generated document non-trivial", (body.result || "").length > 500, `${(body.result || "").length} chars`);
  fs.writeFileSync(
    path.join(ARTIFACTS, "generated-document.md"),
    body.result || "(empty)",
    "utf-8"
  );

  // 9. Unauthenticated access is still refused through CloudFront
  const noAuth = await api.get(`${BASE_URL}/tasks`, { headers: {} });
  check("unauthenticated /tasks rejected", noAuth.status() === 401, `HTTP ${noAuth.status()}`);
} catch (err) {
  check("test run completed without exception", false, String(err));
  try {
    await shot(page, "failure");
  } catch {}
} finally {
  check("no console errors", consoleErrors.length === 0, consoleErrors.join(" | "));
  check("no uncaught page exceptions", pageErrors.length === 0, pageErrors.join(" | "));
  check("no failed network requests", failedRequests.length === 0, failedRequests.join(" | "));

  const failed = checks.filter((c) => !c.ok);
  fs.writeFileSync(
    path.join(ARTIFACTS, "acceptance-report.json"),
    JSON.stringify({ baseUrl: BASE_URL, ranAt: new Date().toISOString(), checks }, null, 2),
    "utf-8"
  );
  await browser.close();

  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  if (failed.length) {
    console.log("FAILED:");
    for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`);
    process.exit(1);
  }
  console.log("ACCEPTANCE PASSED");
}
