/*
 * Spec Writer real-time dashboard.
 *
 * Dependency free: no framework, no bundler, no CDN. The file is served as a
 * static asset by the FastAPI sub-agent and works fully offline.
 *
 * Data flow: WebSocket /ws delivers a `snapshot` message on connect and then
 * incremental events (task_created, task_updated, task_completed, task_failed,
 * workflow_event, pong). GET /tasks is used as a refetch on reconnect and
 * GET /tasks/{task_id} supplies the full document for the preview panel.
 */

(function () {
  "use strict";

  // --- Configuration ---

  var PING_INTERVAL_MS = 25000;
  var BACKOFF_STEPS_MS = [1000, 2000, 4000, 8000, 10000];
  var EVENT_LOG_LIMIT = 100;
  var ELAPSED_TICK_MS = 1000;

  // A burst of dropped events produces one stream_gap notice per forwarded event,
  // so the task refetch they trigger is coalesced instead of firing per notice.
  var REFETCH_COALESCE_MS = 1500;

  // Subprotocol used to carry the token on the WebSocket handshake, mirroring
  // main.TOKEN_SUBPROTOCOL_PREFIX. Browsers cannot set headers on a handshake, and
  // a subprotocol keeps the secret out of the URL the server logs.
  var TOKEN_SUBPROTOCOL_PREFIX = "dashboard-token.";

  var STAGES = [
    { key: "workspace_detection", label: "工作区检测" },
    { key: "requirements_analysis", label: "需求分析" },
    { key: "user_stories", label: "用户故事" },
    { key: "workflow_planning", label: "工作流规划" },
    { key: "application_design", label: "应用设计" }
  ];

  var DOC_TYPE_LABELS = {
    requirements_spec: "需求规格文档",
    user_stories: "用户故事文档",
    app_design: "应用设计文档"
  };

  var STATUS_LABELS = {
    pending: "等待中",
    dispatched: "已分发",
    in_progress: "生成中",
    completed: "已完成",
    failed: "失败"
  };

  var APPROVAL_STATUS_LABELS = {
    approved: "已批准",
    rejected: "已驳回",
    pending_approval: "待审批"
  };

  var EVENT_LABELS = {
    snapshot: "快照",
    task_created: "任务创建",
    task_updated: "任务更新",
    task_completed: "任务完成",
    task_failed: "任务失败",
    task_approved: "任务批准",
    task_rejected: "任务驳回",
    workflow_event: "工作流",
    stream_gap: "事件丢失",
    pong: "心跳"
  };

  // How many recently seen sequence numbers are remembered for de-duplication
  var SEEN_SEQ_LIMIT = 1000;

  // Workflow event types allowed to move the stage pointer, mirroring
  // main.STAGE_ADVANCING_EVENT_TYPES on the server.
  var STAGE_ADVANCING_EVENTS = ["session_start", "workspace_detection", "stage_advance"];

  // --- State ---

  var state = {
    tasks: {},          // task_id -> task summary
    taskOrder: [],      // task_id insertion order
    workflow: { current_stage: null, stage_history: [], event_count: 0 },
    events: [],         // most recent first
    eventTotal: 0,      // monotonic across reconnects, never reset
    seenSeqs: {},       // seq -> true, so a replayed snapshot event is not counted twice
    seenSeqOrder: [],
    serverBootId: null, // identity of the serving process, see resetSeenSeqs()
    snapshotReceived: false,
    droppedTotal: 0,    // events the server dropped for this client (backpressure)
    selectedTaskId: null,
    connection: "connecting"
  };

  var socket = null;
  var backoffIndex = 0;
  var pingTimer = null;
  var reconnectTimer = null;
  var refetchTimer = null;
  var closedByUnload = false;

  // --- Token ---
  // Optional shared secret (SPEC_WRITER_DASHBOARD_TOKEN on the server). The page is
  // opened as /dashboard/?token=... and the value is kept in sessionStorage so a
  // reload or an in-page navigation does not need it in the URL again.

  var TOKEN_STORAGE_KEY = "specWriterDashboardToken";

  function storedToken() {
    try {
      return (window.sessionStorage && window.sessionStorage.getItem(TOKEN_STORAGE_KEY)) || "";
    } catch (err) {
      return "";
    }
  }

  function rememberToken(token) {
    try {
      if (window.sessionStorage) window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
    } catch (err) {
      // Private mode or a disabled storage: the query string still works.
    }
  }

  function readToken() {
    var fromQuery = "";
    var search = (location.search || "").replace(/^\?/, "");
    search.split("&").forEach(function (pair) {
      var parts = pair.split("=");
      if (decodeURIComponent(parts[0] || "") === "token") {
        fromQuery = decodeURIComponent((parts[1] || "").replace(/\+/g, " "));
      }
    });
    if (fromQuery) {
      rememberToken(fromQuery);
      return fromQuery;
    }
    return storedToken();
  }

  var dashboardToken = readToken();

  function authHeaders(extra) {
    var headers = extra || {};
    if (dashboardToken) headers["X-Dashboard-Token"] = dashboardToken;
    return headers;
  }

  // --- DOM references ---

  var el = {
    connIndicator: document.getElementById("conn-indicator"),
    connText: document.getElementById("conn-text"),
    eventCounter: document.getElementById("event-counter"),
    serverInfo: document.getElementById("server-info"),
    stageTimeline: document.getElementById("stage-timeline"),
    currentStageHint: document.getElementById("current-stage-hint"),
    workflowCount: document.getElementById("workflow-count"),
    taskCount: document.getElementById("task-count"),
    taskList: document.getElementById("task-list"),
    previewTitle: document.getElementById("preview-title"),
    previewBody: document.getElementById("preview-body"),
    eventLog: document.getElementById("event-log")
  };

  // --- Helpers ---

  function escapeHtml(value) {
    return String(value === null || value === undefined ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatTime(ts) {
    if (!ts) return "--:--:--";
    var date = new Date(ts * 1000);
    var pad = function (n) { return n < 10 ? "0" + n : String(n); };
    return pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds());
  }

  function formatDuration(seconds) {
    if (seconds < 0 || !isFinite(seconds)) return "0.0s";
    if (seconds < 60) return seconds.toFixed(1) + "s";
    var mins = Math.floor(seconds / 60);
    var rest = Math.floor(seconds % 60);
    return mins + "m" + (rest < 10 ? "0" + rest : rest) + "s";
  }

  function docTypeLabel(docType) {
    if (!docType) return "未知类型";
    return DOC_TYPE_LABELS[docType] || docType;
  }

  function statusLabel(status) {
    return STATUS_LABELS[status] || status || "未知";
  }

  function taskElapsedSeconds(task) {
    var start = task.created_at || 0;
    if (!start) return 0;
    var end = task.status === "completed" || task.status === "failed"
      ? (task.completed_at || task.updated_at || start)
      : Date.now() / 1000;
    return end - start;
  }

  // --- Minimal markdown renderer ---
  // Input is HTML-escaped FIRST, so document text can never inject markup.

  function renderInline(text) {
    return text
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  }

  function renderMarkdown(source) {
    var lines = escapeHtml(source).split(/\r?\n/);
    var html = [];
    var inCode = false;
    var inList = false;

    function closeList() {
      if (inList) {
        html.push("</ul>");
        inList = false;
      }
    }

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];

      if (/^\s*```/.test(line)) {
        if (inCode) {
          html.push("</pre>");
          inCode = false;
        } else {
          closeList();
          html.push("<pre>");
          inCode = true;
        }
        continue;
      }

      if (inCode) {
        html.push(line);
        continue;
      }

      var heading = /^(#{1,6})\s+(.*)$/.exec(line);
      if (heading) {
        closeList();
        var level = Math.min(heading[1].length, 3);
        html.push("<h" + level + ">" + renderInline(heading[2]) + "</h" + level + ">");
        continue;
      }

      var bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
      if (bullet) {
        if (!inList) {
          html.push("<ul>");
          inList = true;
        }
        html.push("<li>" + renderInline(bullet[1]) + "</li>");
        continue;
      }

      if (!line.trim()) {
        closeList();
        continue;
      }

      closeList();
      html.push("<p>" + renderInline(line) + "</p>");
    }

    if (inCode) html.push("</pre>");
    closeList();

    return html.join("\n");
  }

  // --- Rendering ---

  function renderConnection() {
    var labels = {
      connecting: "连接中...",
      connected: "已连接",
      reconnecting: "重连中...",
      disconnected: "已断开"
    };
    el.connIndicator.setAttribute("data-state", state.connection);
    el.connText.textContent = labels[state.connection] || state.connection;
  }

  function renderCounters() {
    el.eventCounter.textContent = "事件 " + state.eventTotal +
      (state.droppedTotal > 0 ? " (丢失 " + state.droppedTotal + ")" : "");
    el.workflowCount.textContent = state.workflow.event_count || 0;
    el.taskCount.textContent = state.taskOrder.length;
  }

  function renderStages() {
    var current = state.workflow.current_stage;
    var visited = {};
    (state.workflow.stage_history || []).forEach(function (entry) {
      if (entry && entry.stage) visited[entry.stage] = true;
    });

    var currentIndex = -1;
    for (var s = 0; s < STAGES.length; s++) {
      if (STAGES[s].key === current) currentIndex = s;
    }

    var html = STAGES.map(function (stage, index) {
      var cls = "";
      if (stage.key === current) {
        cls = "current";
      } else if (visited[stage.key] || (currentIndex >= 0 && index < currentIndex)) {
        cls = "done";
      }
      return "<li class=\"" + cls + "\">" +
        "<span class=\"stage-name\">" + escapeHtml(stage.label) + "</span>" +
        "<span class=\"stage-key\">" + escapeHtml(stage.key) + "</span>" +
        "</li>";
    }).join("");

    el.stageTimeline.innerHTML = html;

    var label = "等待事件";
    if (current) {
      var match = STAGES.filter(function (s) { return s.key === current; })[0];
      label = match ? match.label + " (" + current + ")" : current;
    }
    el.currentStageHint.textContent = "当前阶段: " + label;
  }

  function renderTasks() {
    if (state.taskOrder.length === 0) {
      el.taskList.innerHTML =
        "<p class=\"empty\">暂无任务。启动 <code>npm run step7</code> 后任务会自动出现。</p>";
      return;
    }

    var html = state.taskOrder.map(function (taskId) {
      var task = state.tasks[taskId];
      var status = task.status || "pending";
      var canView = status === "completed" && (task.result_length || 0) > 0;
      var errorRow = task.error
        ? "<div class=\"task-error\">错误: " + escapeHtml(task.error) + "</div>"
        : "";

      // Approval badge
      var approvalBadge = "";
      if (task.approval_status === "approved") {
        approvalBadge = "<span class=\"badge\" data-approval=\"approved\">已批准</span>";
      } else if (task.approval_status === "rejected") {
        approvalBadge = "<span class=\"badge\" data-approval=\"rejected\">已驳回</span>";
      }

      // Rejection reason display
      var rejectionRow = "";
      if (task.approval_status === "rejected" && task.rejection_reason) {
        rejectionRow = "<div class=\"task-rejection\">驳回原因: " + escapeHtml(task.rejection_reason) + "</div>";
      }

      // Approval buttons: show for completed tasks with no approval decision yet
      var approvalButtons = "";
      if (status === "completed" && (!task.approval_status || task.approval_status === "pending_approval")) {
        approvalButtons =
          "<button type=\"button\" class=\"btn-approve\" data-approve-task=\"" + escapeHtml(task.task_id) + "\">批准</button>" +
          "<button type=\"button\" class=\"btn-reject\" data-reject-task=\"" + escapeHtml(task.task_id) + "\">驳回</button>";
      }

      return "<article class=\"task-card\" data-status=\"" + escapeHtml(status) + "\">" +
        "<div class=\"task-head\">" +
          "<span class=\"task-doc-type\">" + escapeHtml(docTypeLabel(task.doc_type)) + "</span>" +
          "<span class=\"badge\" data-status=\"" + escapeHtml(status) + "\">" +
            escapeHtml(statusLabel(status)) + "</span>" +
          approvalBadge +
        "</div>" +
        "<div class=\"task-meta\">" +
          "<span class=\"task-id\" title=\"" + escapeHtml(task.task_id) + "\">" +
            escapeHtml(String(task.task_id).substring(0, 8)) + "</span>" +
          "<span class=\"task-elapsed\" data-task-id=\"" + escapeHtml(task.task_id) + "\">耗时 " +
            escapeHtml(formatDuration(taskElapsedSeconds(task))) + "</span>" +
          "<span>文档 " + escapeHtml(String(task.result_length || 0)) + " 字符</span>" +
          "<span>上下文 " + escapeHtml(String(task.context_length || 0)) + " 字符</span>" +
        "</div>" +
        errorRow +
        rejectionRow +
        "<div class=\"task-actions\">" +
          "<button type=\"button\" data-view-task=\"" + escapeHtml(task.task_id) + "\"" +
            (canView ? "" : " disabled") + ">查看文档</button>" +
          approvalButtons +
        "</div>" +
      "</article>";
    }).join("");

    el.taskList.innerHTML = html;
  }

  function renderEventLog() {
    var html = state.events.slice(0, EVENT_LOG_LIMIT).map(function (event) {
      return "<li data-type=\"" + escapeHtml(event.type) + "\">" +
        "<span class=\"ev-ts\">" + escapeHtml(formatTime(event.ts)) + "</span>" +
        "<span class=\"ev-type\">" + escapeHtml(EVENT_LABELS[event.type] || event.type) + "</span>" +
        "<span class=\"ev-detail\">" + escapeHtml(describeEvent(event)) + "</span>" +
      "</li>";
    }).join("");
    el.eventLog.innerHTML = html;
  }

  function describeEvent(event) {
    var data = event.data || {};
    if (event.type === "stream_gap") {
      return "服务端丢弃了 " + (data.dropped || 0) + " 条事件 (累计 " +
        (data.dropped_total || 0) + ")";
    }
    if (event.type === "workflow_event") {
      var parts = [data.event_type || "unknown"];
      if (data.stage) parts.push("stage=" + data.stage);
      if (data.detail) {
        var keys = Object.keys(data.detail).slice(0, 3);
        keys.forEach(function (key) {
          parts.push(key + "=" + shortValue(data.detail[key]));
        });
      }
      return parts.join(" ");
    }
    if (data.task_id) {
      var summary = String(data.task_id).substring(0, 8);
      if (data.doc_type) summary += " " + data.doc_type;
      if (data.status) summary += " " + data.status;
      if (data.result_length) summary += " " + data.result_length + "chars";
      if (data.error) summary += " " + data.error;
      return summary;
    }
    return "";
  }

  function shortValue(value) {
    if (value === null || value === undefined) return "-";
    var text = typeof value === "object" ? JSON.stringify(value) : String(value);
    return text.length > 40 ? text.substring(0, 40) + "..." : text;
  }

  function tickElapsed() {
    var nodes = el.taskList.querySelectorAll(".task-elapsed");
    for (var i = 0; i < nodes.length; i++) {
      var taskId = nodes[i].getAttribute("data-task-id");
      var task = state.tasks[taskId];
      if (!task) continue;
      nodes[i].textContent = "耗时 " + formatDuration(taskElapsedSeconds(task));
    }
  }

  // --- State updates ---

  function upsertTask(task) {
    if (!task || !task.task_id) return;
    var existing = state.tasks[task.task_id];
    if (!existing) {
      state.taskOrder.push(task.task_id);
      state.tasks[task.task_id] = task;
      return;
    }

    // Merge by updated_at so a snapshot or a /tasks refetch that raced with a
    // live task_completed can never overwrite the newer state with older data.
    var incomingAt = task.updated_at || 0;
    var existingAt = existing.updated_at || 0;
    if (incomingAt < existingAt) return;

    // De-duplicate by task_id: the terminal update arrives twice
    // (task_updated plus task_completed/task_failed).
    Object.keys(task).forEach(function (key) {
      if (task[key] !== null && task[key] !== undefined) existing[key] = task[key];
    });
  }

  function resetSeenSeqs() {
    state.seenSeqs = {};
    state.seenSeqOrder = [];
  }

  function trackServerIdentity(server) {
    // `seq` is a per-process counter that restarts at 1 when the sub-agent does
    // (a crash, a --reload, a code change mid-demo). Without forgetting the old
    // numbers every live event after a restart would look like a duplicate of a
    // replayed one and the page would freeze until a manual reload.
    var bootId = (server && server.boot_id) || null;
    if (!bootId) return;
    if (state.serverBootId !== null && state.serverBootId !== bootId) {
      resetSeenSeqs();
      state.workflow = { current_stage: null, stage_history: [], event_count: 0 };
    }
    state.serverBootId = bootId;
  }

  function markSeen(seq) {
    if (!seq) return false;              // snapshot/pong carry seq 0
    if (state.seenSeqs[seq]) return true;
    state.seenSeqs[seq] = true;
    state.seenSeqOrder.push(seq);
    if (state.seenSeqOrder.length > SEEN_SEQ_LIMIT) {
      var stale = state.seenSeqOrder.shift();
      delete state.seenSeqs[stale];
    }
    return false;
  }

  function insertEvent(event) {
    // Per-connection messages (stream_gap, pong) carry seq 0 because they are not
    // bus events. Ordering those by seq would sort them past every real event to
    // the tail of the log, where the length cap removes them immediately, which is
    // exactly the case a gap notice exists for. They go to the head by arrival.
    var index = 0;
    if (event.seq) {
      // Bus events keep the log ordered by seq: a worker-thread publish is deferred
      // one loop iteration, so arrival order can lag the sequence numbers.
      while (index < state.events.length && (state.events[index].seq || 0) > event.seq) {
        index++;
      }
    }
    state.events.splice(index, 0, event);
    if (state.events.length > EVENT_LOG_LIMIT) {
      state.events.length = EVENT_LOG_LIMIT;
    }
  }

  function pushEvent(event) {
    insertEvent(event);
    state.eventTotal += 1;
  }

  function applySnapshot(message) {
    var data = message.data || {};
    // Done first: a restarted server reissues sequence numbers, so the seen-seq
    // window has to be cleared before this snapshot's events are de-duplicated.
    trackServerIdentity(data.server);

    // Tasks are merged, not replaced: upsertTask keeps the newer updated_at.
    (data.tasks || []).forEach(upsertTask);
    state.workflow = data.workflow || { current_stage: null, stage_history: [], event_count: 0 };

    (data.events || []).forEach(function (event) {
      if (markSeen(event.seq)) return;   // already rendered before the reconnect
      insertEvent(event);
      state.eventTotal += 1;             // monotonic, never rolls back
    });

    state.snapshotReceived = true;
    if (data.server) {
      el.serverInfo.textContent = data.server.service + " v" + data.server.version;
    }

    renderAll();
  }

  function applyEvent(message) {
    if (markSeen(message.seq)) return;   // duplicate of a snapshot replay

    switch (message.type) {
      case "task_created":
      case "task_updated":
      case "task_completed":
      case "task_failed":
      case "task_approved":
      case "task_rejected":
        upsertTask(message.data);
        pushEvent(message);
        renderTasks();
        break;
      case "workflow_event":
        applyWorkflowEvent(message.data);
        pushEvent(message);
        renderStages();
        break;
      case "stream_gap":
        // Backpressure discarded events for this client: show the discontinuity
        // instead of leaving a silent hole, and refetch the task list. The refetch
        // is coalesced because a drop burst produces one notice per forwarded event
        // and every /tasks call scans the whole task directory on the server.
        state.droppedTotal += (message.data && message.data.dropped) || 0;
        pushEvent(message);
        scheduleRefetchTasks();
        break;
      case "pong":
        // Keep-alive reply, not worth logging.
        return;
      default:
        pushEvent(message);
        break;
    }
    renderCounters();
    renderEventLog();
  }

  function applyWorkflowEvent(data) {
    if (!data) return;

    // A new orchestrator session starts from a clean timeline, mirroring the
    // server side reset in main._record_workflow_event.
    if (data.event_type === "session_start") {
      state.workflow = {
        current_stage: null,
        stage_history: [],
        event_count: 0,
        session_id: data.session_id || null
      };
    }

    // An event the server tagged as belonging to another, concurrent orchestrator
    // run stays in the log but must not move this session's timeline.
    if (data.foreign_session) return;
    if (
      data.session_id &&
      state.workflow.session_id &&
      data.session_id !== state.workflow.session_id
    ) {
      return;
    }
    if (data.session_id) state.workflow.session_id = data.session_id;

    state.workflow.event_count = (state.workflow.event_count || 0) + 1;

    // Only stage advancing events move the pointer. Events such as state_updated
    // name the stage they refer to (often the one just completed), so treating
    // them as the current stage would rewind the timeline.
    var advances = STAGE_ADVANCING_EVENTS.indexOf(data.event_type) !== -1 ||
      !state.workflow.current_stage;
    if (data.stage && advances && state.workflow.current_stage !== data.stage) {
      state.workflow.stage_history = (state.workflow.stage_history || []).concat([
        { stage: data.stage, ts: Date.now() / 1000 }
      ]);
      state.workflow.current_stage = data.stage;
    }
  }

  function renderAll() {
    renderConnection();
    renderCounters();
    renderStages();
    renderTasks();
    renderEventLog();
  }

  // --- HTTP calls ---

  function scheduleRefetchTasks() {
    if (refetchTimer !== null) return;
    refetchTimer = setTimeout(function () {
      refetchTimer = null;
      refetchTasks();
    }, REFETCH_COALESCE_MS);
  }

  function refetchTasks() {
    fetch("/tasks", { headers: authHeaders({ Accept: "application/json" }) })
      .then(function (response) {
        if (!response.ok) throw new Error("HTTP " + response.status);
        return response.json();
      })
      .then(function (payload) {
        // Merge instead of replacing: this response is a separate read of the
        // same state as the snapshot, so it can be older than a live event that
        // already arrived. upsertTask keeps whichever version is newer.
        (payload.tasks || []).forEach(upsertTask);
        renderTasks();
        renderCounters();
      })
      .catch(function (err) {
        console.warn("refetch /tasks failed:", err);
        noteAuthFailure(err);
      });
  }

  function showDocument(taskId) {
    var task = state.tasks[taskId];
    el.previewTitle.textContent = docTypeLabel(task && task.doc_type) + " - 加载中...";
    el.previewBody.innerHTML = "<p class=\"empty\">正在获取文档...</p>";

    fetch("/tasks/" + encodeURIComponent(taskId), {
      headers: authHeaders({ Accept: "application/json" })
    })
      .then(function (response) {
        if (!response.ok) throw new Error("HTTP " + response.status);
        return response.json();
      })
      .then(function (payload) {
        state.selectedTaskId = taskId;
        var content = payload.result || payload.error || "(文档为空)";
        el.previewTitle.textContent =
          docTypeLabel(payload.doc_type) + " - " + String(taskId).substring(0, 8) +
          " (" + (payload.result ? payload.result.length : 0) + " 字符)";
        el.previewBody.innerHTML = renderMarkdown(content);
        el.previewBody.scrollTop = 0;
      })
      .catch(function (err) {
        el.previewTitle.textContent = "文档加载失败";
        el.previewBody.innerHTML = "<p class=\"empty\">" + escapeHtml(String(err)) + "</p>";
      });
  }

  // --- Approval API calls ---

  function approveTask(taskId) {
    fetch("/tasks/" + encodeURIComponent(taskId) + "/approve", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({})
    })
      .then(function (response) {
        if (!response.ok) throw new Error("HTTP " + response.status);
        return response.json();
      })
      .then(function (payload) {
        upsertTask({
          task_id: taskId,
          approval_status: payload.approval_status,
          updated_at: payload.updated_at
        });
        renderTasks();
      })
      .catch(function (err) {
        console.warn("approve failed:", err);
      });
  }

  function promptRejectTask(taskId) {
    var reason = prompt("请输入驳回原因 (可选):");
    if (reason === null) return; // user cancelled

    fetch("/tasks/" + encodeURIComponent(taskId) + "/reject", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ rejection_reason: reason || null })
    })
      .then(function (response) {
        if (!response.ok) throw new Error("HTTP " + response.status);
        return response.json();
      })
      .then(function (payload) {
        upsertTask({
          task_id: taskId,
          approval_status: payload.approval_status,
          rejection_reason: payload.rejection_reason,
          updated_at: payload.updated_at
        });
        renderTasks();
      })
      .catch(function (err) {
        console.warn("reject failed:", err);
      });
  }

  // --- WebSocket lifecycle ---

  function wsUrl() {
    return location.origin.replace(/^http/, "ws") + "/ws";
  }

  function wsProtocols() {
    // Empty list means "no subprotocol", which is what an unauthenticated
    // localhost server expects.
    return dashboardToken ? [TOKEN_SUBPROTOCOL_PREFIX + dashboardToken] : [];
  }

  function noteAuthFailure(reason) {
    // The server closes a rejected handshake with 1008 and answers HTTP 401 on the
    // REST endpoints. Without a hint the page would just cycle 重连中 forever.
    el.serverInfo.textContent = dashboardToken
      ? "认证失败: 令牌被拒绝 (" + String(reason || "1008") + ")"
      : "认证失败: 需要令牌，请使用 /dashboard/?token=<SPEC_WRITER_DASHBOARD_TOKEN>";
  }

  function setConnection(next) {
    state.connection = next;
    renderConnection();
  }

  function stopPing() {
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  function startPing() {
    stopPing();
    pingTimer = setInterval(function () {
      if (socket && socket.readyState === WebSocket.OPEN) {
        try {
          socket.send("ping");
        } catch (err) {
          console.warn("ping failed:", err);
        }
      }
    }, PING_INTERVAL_MS);
  }

  function scheduleReconnect() {
    if (closedByUnload || reconnectTimer !== null) return;
    var delay = BACKOFF_STEPS_MS[Math.min(backoffIndex, BACKOFF_STEPS_MS.length - 1)];
    backoffIndex += 1;
    setConnection("reconnecting");
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function connect() {
    var wasReconnect = backoffIndex > 0;
    setConnection(wasReconnect ? "reconnecting" : "connecting");

    try {
      socket = new WebSocket(wsUrl(), wsProtocols());
    } catch (err) {
      console.warn("websocket construction failed:", err);
      scheduleReconnect();
      return;
    }

    socket.onopen = function () {
      backoffIndex = 0;
      setConnection("connected");
      startPing();
      if (wasReconnect) {
        // The snapshot covers the state; this refetch is a belt-and-braces read
        // that merges by updated_at, so it can only add or refresh cards, never
        // roll one back to an older status.
        refetchTasks();
      }
    };

    socket.onmessage = function (event) {
      var message;
      try {
        message = JSON.parse(event.data);
      } catch (err) {
        console.warn("bad message:", event.data);
        return;
      }
      if (message.type === "snapshot") {
        applySnapshot(message);
      } else {
        applyEvent(message);
      }
    };

    socket.onclose = function (event) {
      stopPing();
      socket = null;
      if (closedByUnload) return;
      setConnection("disconnected");
      // A handshake the server refused (bad token, foreign Origin) never delivers a
      // snapshot; browsers report it as a plain 1006 close after an HTTP 403. Say so
      // instead of letting the backoff loop cycle 重连中 with no explanation.
      if (!state.snapshotReceived) noteAuthFailure((event && event.code) || "");
      scheduleReconnect();
    };

    socket.onerror = function () {
      // onclose always follows, reconnect is handled there.
      setConnection("disconnected");
    };
  }

  // --- Wiring ---

  el.taskList.addEventListener("click", function (event) {
    var target = event.target;
    if (!target || !target.getAttribute) return;
    var taskId = target.getAttribute("data-view-task");
    if (taskId) showDocument(taskId);

    // Approve button
    var approveId = target.getAttribute("data-approve-task");
    if (approveId) approveTask(approveId);

    // Reject button
    var rejectId = target.getAttribute("data-reject-task");
    if (rejectId) promptRejectTask(rejectId);
  });

  window.addEventListener("beforeunload", function () {
    closedByUnload = true;
    stopPing();
    if (socket) socket.close();
  });

  setInterval(tickElapsed, ELAPSED_TICK_MS);
  renderAll();
  refetchTasks();
  connect();
})();
