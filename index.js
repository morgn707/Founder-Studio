import fs from "node:fs/promises";
import path from "node:path";
import express from "express";

const app = express();
app.use(express.json({ limit: "2mb" }));

const PORT = Number.parseInt(process.env.PORT || "3000", 10) || 3000;
const WORKSPACE_DIR = path.resolve(process.env.WORKSPACE_DIR || "./workspace");
const STORE_ROOT = path.resolve(process.env.SNAPSHOT_STORE_DIR || "./data/sessions");

const MAX_SNAPSHOTS_PER_SESSION = Math.max(
  1,
  Number.parseInt(process.env.MAX_SNAPSHOTS_PER_SESSION || "30", 10) || 30
);

const MAX_SNAPSHOT_FILE_BYTES = Math.max(
  1024,
  Number.parseInt(process.env.MAX_SNAPSHOT_FILE_BYTES || String(512 * 1024), 10) || 512 * 1024
);

const ALLOWED_AGENTS = new Set(["auto", "frontend", "backend", "qa"]);

const ROLE_ALLOWED_FILES = {
  auto: ["index.html", "styles.css", "app.js", "server.js"],
  frontend: ["index.html", "styles.css", "app.js"],
  backend: ["server.js", "package.json"],
  qa: ["index.html", "styles.css", "app.js", "server.js"]
};

const ROLE_SYSTEM_PROMPTS = {
  auto: "أنت المدير التنفيذي (CEO) لنظام تطوير متعدد الوكلاء. خطط للتعديل ونسّق بين الواجهة والخادم والاختبار بدقة.",
  frontend: "أنت وكيل الواجهة الأمامية (Frontend). ركّز على تجربة الجوال، البساطة، والوضوح البصري دون كسر الوظائف.",
  backend: "أنت وكيل الخادم (Backend). حافظ على أمان المسارات، ثبات التخزين، وسلامة عقود الـ API.",
  qa: "أنت وكيل الجودة (QA). راجع الأخطاء المحتملة، الحالات الحدية، وتناسق البيانات بين العميل والخادم."
};

const PROVIDER_CONFIG = {
  openai: {
    url: "https://api.openai.com/v1/chat/completions",
    apiKeyEnv: "OPENAI_API_KEY",
    defaultModel: "gpt-4o-mini"
  },
  openrouter: {
    url: "https://openrouter.ai/api/v1/chat/completions",
    apiKeyEnv: "OPENROUTER_API_KEY",
    defaultModel: "openai/gpt-4o-mini"
  }
};

const ROLE_ENV_KEYS = {
  auto: "CEO",
  frontend: "FRONTEND",
  backend: "BACKEND",
  qa: "QA"
};

// ============================================================================
// التخزين على القرص + قفل الكتابة لكل جلسة
// ============================================================================
const sessionStore = new Map();
const writeLocks = new Map();

function sanitizeSessionKey(sessionId = "default") {
  const raw = String(sessionId || "default").trim() || "default";
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function getSessionFilePath(sessionId = "default") {
  const safeKey = sanitizeSessionKey(sessionId);
  const target = path.resolve(STORE_ROOT, `${safeKey}.json`);
  if (!target.startsWith(`${STORE_ROOT}${path.sep}`)) {
    throw new Error("مسار تخزين جلسة غير مسموح.");
  }
  return target;
}

function resolveSafeWorkspacePath(workspaceDir, relativeFile) {
  const root = path.resolve(workspaceDir);
  const target = path.resolve(root, relativeFile);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error(`مسار ملف غير مسموح: ${relativeFile}`);
  }
  return target;
}

function enqueueSessionWrite(sessionId, task) {
  const key = sanitizeSessionKey(sessionId);
  const prev = writeLocks.get(key) || Promise.resolve();
  const next = prev.then(task, task);
  writeLocks.set(key, next.catch(() => {}));
  return next;
}

function createEmptyState() {
  return { loaded: false, files: {}, snapshots: new Map() };
}

function serializeState(state) {
  return {
    updatedAt: new Date().toISOString(),
    files: state.files || {},
    snapshots: Array.from(state.snapshots.values())
  };
}

function hydrateState(state, rawData) {
  state.files =
    rawData?.files && typeof rawData.files === "object"
      ? structuredClone(rawData.files)
      : {};
  state.snapshots = new Map();

  if (Array.isArray(rawData?.snapshots)) {
    for (const snap of rawData.snapshots) {
      if (snap && typeof snap.id === "string") {
        state.snapshots.set(snap.id, {
          id: snap.id,
          agent: snap.agent || "auto",
          createdAt: snap.createdAt || null,
          files:
            snap.files && typeof snap.files === "object"
              ? structuredClone(snap.files)
              : {}
        });
      }
    }
  }
}

async function persistSessionToDisk(sessionId, state) {
  const filePath = getSessionFilePath(sessionId);
  const tmpPath = `${filePath}.tmp`;
  const payload = JSON.stringify(serializeState(state), null, 2);

  await enqueueSessionWrite(sessionId, async () => {
    await fs.mkdir(STORE_ROOT, { recursive: true });
    await fs.writeFile(tmpPath, payload, "utf8");
    await fs.rename(tmpPath, filePath);
  });
}

async function getSessionStateAsync(sessionId = "default") {
  const key = sanitizeSessionKey(sessionId);
  let state = sessionStore.get(key);

  if (!state) {
    state = createEmptyState();
    sessionStore.set(key, state);
  }

  if (!state.loaded) {
    const filePath = getSessionFilePath(key);
    try {
      const raw = await fs.readFile(filePath, "utf8");
      hydrateState(state, JSON.parse(raw));
    } catch (err) {
      if (err?.code !== "ENOENT") {
        console.error(`[sessionStore] تعذر قراءة جلسة ${key}:`, err.message);
      }
    } finally {
      state.loaded = true;
    }
  }

  return state;
}

function trimSnapshotsMap(snapshotsMap, maxCount = MAX_SNAPSHOTS_PER_SESSION) {
  const entries = Array.from(snapshotsMap.entries()).sort(([, a], [, b]) => {
    const timeA = a?.createdAt ? Date.parse(a.createdAt) : 0;
    const timeB = b?.createdAt ? Date.parse(b.createdAt) : 0;
    return timeA - timeB;
  });

  const removedIds = [];
  while (entries.length > maxCount) {
    const [oldestId] = entries.shift();
    snapshotsMap.delete(oldestId);
    removedIds.push(oldestId);
  }
  return removedIds;
}

function filterSnapshotFiles(files = {}, maxBytes = MAX_SNAPSHOT_FILE_BYTES) {
  const kept = {};
  const skipped = [];

  for (const [filePath, content] of Object.entries(files || {})) {
    const text = typeof content === "string" ? content : String(content ?? "");
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxBytes) {
      skipped.push({ file: filePath, bytes });
      continue;
    }
    kept[filePath] = text;
  }

  return { kept, skipped };
}

async function saveSessionSnapshot(sessionId, snapshotMeta, files = {}) {
  const state = await getSessionStateAsync(sessionId);
  const { kept, skipped } = filterSnapshotFiles(files);
  const clonedFiles = structuredClone(kept);

  state.snapshots.set(snapshotMeta.id, {
    id: snapshotMeta.id,
    agent: snapshotMeta.agent || "auto",
    createdAt: snapshotMeta.createdAt || new Date().toISOString(),
    files: clonedFiles
  });

  const prunedSnapshotIds = trimSnapshotsMap(state.snapshots, MAX_SNAPSHOTS_PER_SESSION);
  state.files = clonedFiles;
  await persistSessionToDisk(sessionId, state);

  return {
    savedId: snapshotMeta.id,
    totalSnapshots: state.snapshots.size,
    prunedSnapshotIds,
    skippedLargeFiles: skipped
  };
}

async function applyRestoredSnapshotToSession(sessionId, snapshotId, restoredFiles) {
  const state = await getSessionStateAsync(sessionId);
  state.files = structuredClone(restoredFiles || {});
  await persistSessionToDisk(sessionId, state);
}

// ============================================================================
// Unified Diff + المزوّدون
// ============================================================================
function buildUnifiedDiff(filePath, oldText = "", newText = "", contextLines = 3) {
  if (oldText === newText) return "";

  const a = String(oldText).split("\n");
  const b = String(newText).split("\n");
  const m = a.length;
  const n = b.length;

  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ type: " ", line: a[i], oldIdx: i, newIdx: j });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: "-", line: a[i], oldIdx: i, newIdx: j });
      i++;
    } else {
      ops.push({ type: "+", line: b[j], oldIdx: i, newIdx: j });
      j++;
    }
  }
  while (i < m) {
    ops.push({ type: "-", line: a[i], oldIdx: i, newIdx: j });
    i++;
  }
  while (j < n) {
    ops.push({ type: "+", line: b[j], oldIdx: i, newIdx: j });
    j++;
  }

  const changedIndices = ops
    .map((op, idx) => (op.type === " " ? -1 : idx))
    .filter((idx) => idx !== -1);
  if (changedIndices.length === 0) return "";

  const ranges = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) prev.end = Math.max(prev.end, end);
    else ranges.push({ start, end });
  }

  const hunks = ranges.map(({ start, end }) => {
    const slice = ops.slice(start, end + 1);
    const oldStart = slice.find((x) => x.type !== "+")?.oldIdx ?? i;
    const newStart = slice.find((x) => x.type !== "-")?.newIdx ?? j;
    const oldCount = slice.filter((x) => x.type !== "+").length;
    const newCount = slice.filter((x) => x.type !== "-").length;
    return [
      `@@ -${oldStart + 1},${oldCount} +${newStart + 1},${newCount} @@`,
      ...slice.map((x) => `${x.type}${x.line}`)
    ].join("\n");
  });

  return [`--- a/${filePath}`, `+++ b/${filePath}`, ...hunks].join("\n");
}

function safeParseJsonObject(rawText) {
  if (!rawText || typeof rawText !== "string") return null;
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function resolveRoleModel(providerKey, modelRole) {
  const prefix = providerKey.toUpperCase();
  const normalizedRole = String(modelRole || "auto").trim().toLowerCase();
  const roleTag = ROLE_ENV_KEYS[normalizedRole] || "CEO";
  return (
    process.env[`${prefix}_${roleTag}_MODEL`] ||
    process.env[`${prefix}_MODEL`] ||
    PROVIDER_CONFIG[providerKey].defaultModel
  );
}

async function callConfiguredProvider({
  provider,
  modelRole = "auto",
  systemPrompt,
  allowedFiles = [],
  userPrompt,
  contextFiles = {}
}) {
  const key = String(provider || "").trim().toLowerCase();
  const cfg = PROVIDER_CONFIG[key];
  if (!cfg) throw new Error(`المزوّد غير مدعوم: ${provider}`);

  const apiKey = process.env[cfg.apiKeyEnv];
  if (!apiKey) throw new Error(`مفتاح البيئة ${cfg.apiKeyEnv} غير مضبوط.`);

  const model = resolveRoleModel(key, modelRole);
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`
  };
  if (key === "openrouter") {
    if (process.env.OPENROUTER_REFERER) headers["HTTP-Referer"] = process.env.OPENROUTER_REFERER;
    headers["X-Title"] = process.env.OPENROUTER_TITLE || "Founder Studio";
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60_000);

  try {
    const response = await fetch(cfg.url, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: `${systemPrompt}\nأعد JSON فقط: {"summary":"...","updatedFiles":{"index.html":"..."}} ضمن: ${allowedFiles.join(", ")}`
          },
          {
            role: "user",
            content: JSON.stringify({ targetAgent: modelRole, instruction: userPrompt, files: contextFiles })
          }
        ]
      })
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(`فشل نداء ${key} (${response.status}): ${errText.slice(0, 300)}`);
    }

    const data = await response.json();
    const parsed = safeParseJsonObject(data?.choices?.[0]?.message?.content ?? "");
    const allowedSet = new Set(allowedFiles);
    const rawUpdated =
      parsed?.updatedFiles && typeof parsed.updatedFiles === "object" ? parsed.updatedFiles : {};

    const filtered = Object.fromEntries(
      Object.entries(rawUpdated).filter(([filePath]) => allowedSet.has(filePath))
    );
    const nextFiles = { ...contextFiles, ...filtered };

    const changes = Object.keys(filtered)
      .map((filePath) => {
        const diff = buildUnifiedDiff(filePath, contextFiles[filePath] ?? "", nextFiles[filePath] ?? "");
        return diff ? { file: filePath, agent: modelRole, model, diff } : null;
      })
      .filter(Boolean);

    return {
      summary: String(parsed?.summary || "تم تنفيذ التعديل."),
      modelUsed: model,
      changes,
      updatedFiles: nextFiles
    };
  } finally {
    clearTimeout(timeout);
  }
}

function runMockAgent({ targetAgent, prompt, contextFiles = {} }) {
  const baseHtml =
    contextFiles["index.html"] ||
    '<!doctype html><html lang="ar" dir="rtl"><body><main id="app">Founder Studio</main></body></html>';
  const marker = `<!-- ${targetAgent}: ${String(prompt).slice(0, 80)} -->`;
  const updatedHtml = baseHtml.includes(marker) ? baseHtml : `${baseHtml}\n${marker}`;
  const nextFiles = { ...contextFiles, "index.html": updatedHtml };
  const diff = buildUnifiedDiff("index.html", baseHtml, updatedHtml);

  return {
    summary: `[MOCK/${targetAgent}] تم تطبيق تعديل تجريبي: ${prompt}`,
    modelUsed: `mock-${targetAgent}`,
    changes: diff ? [{ file: "index.html", agent: targetAgent, diff }] : [],
    updatedFiles: nextFiles
  };
}

function findNearestSnapshot(snapshotsMap, requestedId) {
  const entries = Array.from(snapshotsMap.values())
    .filter((snap) => snap && typeof snap.id === "string")
    .sort((a, b) => (a.createdAt ? Date.parse(a.createdAt) : 0) - (b.createdAt ? Date.parse(b.createdAt) : 0));

  if (entries.length === 0) return { nearest: null, oldestAvailable: null, latestAvailable: null };
  const idMatch = String(requestedId || "").match(/(\d{10,13})/);
  const targetTime = idMatch ? Number(idMatch[1]) : null;

  let nearest = entries[0];
  if (targetTime !== null) {
    let bestDiff = Math.abs((nearest.createdAt ? Date.parse(nearest.createdAt) : 0) - targetTime);
    for (const snap of entries) {
      const diff = Math.abs((snap.createdAt ? Date.parse(snap.createdAt) : 0) - targetTime);
      if (diff < bestDiff) {
        nearest = snap;
        bestDiff = diff;
      }
    }
  }

  return { nearest, oldestAvailable: entries[0], latestAvailable: entries[entries.length - 1] };
}

// ============================================================================
// المسارات (API Routes)
// ============================================================================
app.post("/api/founder-run", async (req, res) => {
  try {
    const { sessionId = "default", provider = "mock", targetAgent = "auto", prompt = "", files = {} } =
      req.body || {};
    const cleanSessionId = sanitizeSessionKey(sessionId);
    const cleanAgent = ALLOWED_AGENTS.has(String(targetAgent).toLowerCase())
      ? String(targetAgent).toLowerCase()
      : "auto";
    const cleanProvider = String(provider || "mock").trim().toLowerCase();
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) return res.status(400).json({ ok: false, error: "مطلوب تمرير prompt." });

    const state = await getSessionStateAsync(cleanSessionId);
    const contextFiles =
      files && typeof files === "object" && Object.keys(files).length > 0 ? files : state.files;

    const execution =
      cleanProvider === "mock"
        ? runMockAgent({ targetAgent: cleanAgent, prompt: cleanPrompt, contextFiles })
        : await callConfiguredProvider({
            provider: cleanProvider,
            modelRole: cleanAgent,
            systemPrompt: ROLE_SYSTEM_PROMPTS[cleanAgent],
            allowedFiles: ROLE_ALLOWED_FILES[cleanAgent],
            userPrompt: cleanPrompt,
            contextFiles
          });

    const snapshot = {
      id: `snap-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      agent: cleanAgent,
      createdAt: new Date().toISOString()
    };

    const storage = await saveSessionSnapshot(cleanSessionId, snapshot, execution.updatedFiles);
    return res.json({
      ok: true,
      sessionId: cleanSessionId,
      targetAgent: cleanAgent,
      modelUsed: execution.modelUsed,
      delegation: { assignedTo: cleanAgent, allowedFiles: ROLE_ALLOWED_FILES[cleanAgent] },
      summary: execution.summary,
      changes: execution.changes,
      updatedFiles: execution.updatedFiles,
      snapshot,
      storage
    });
  } catch (error) {
    return res.status(500).json({ ok: false, error: error instanceof Error ? error.message : "خطأ." });
  }
});

app.get("/api/snapshots", async (req, res) => {
  try {
    const sessionId =
      typeof req.query?.sessionId === "string" && req.query.sessionId.trim()
        ? req.query.sessionId.trim()
        : "default";
    const state = await getSessionStateAsync(sessionId);
    const snapshots = Array.from(state.snapshots.values())
      .map((snap) => ({
        id: snap.id,
        agent: snap.agent || "auto",
        createdAt: snap.createdAt || null,
        filesCount: Object.keys(snap.files || {}).length
      }))
      .sort((a, b) => (b.createdAt ? Date.parse(b.createdAt) : 0) - (a.createdAt ? Date.parse(a.createdAt) : 0));

    return res.json({ ok: true, sessionId, count: snapshots.length, snapshots });
  } catch (error) {
    return res.status(500).json({ ok: false, error: error instanceof Error ? error.message : "خطأ." });
  }
});

app.post("/api/rollback", async (req, res) => {
  try {
    const {
      sessionId = "default",
      snapshotId,
      autoFallbackToNearest = false,
      syncDisk = false,
      workspaceDir = WORKSPACE_DIR
    } = req.body || {};
    const cleanSessionId = sanitizeSessionKey(sessionId);
    const cleanSnapshotId = String(snapshotId || "").trim();
    if (!cleanSnapshotId) return res.status(400).json({ ok: false, error: "مطلوب snapshotId." });

    const state = await getSessionStateAsync(cleanSessionId);
    let targetSnapshot = state.snapshots.get(cleanSnapshotId);
    let fallbackUsed = false;

    if (!targetSnapshot) {
      const { nearest, oldestAvailable, latestAvailable } = findNearestSnapshot(
        state.snapshots,
        cleanSnapshotId
      );
      if (autoFallbackToNearest && nearest) {
        targetSnapshot = nearest;
        fallbackUsed = true;
      } else {
        return res.status(404).json({
          ok: false,
          code: "SNAPSHOT_PRUNED_OR_MISSING",
          error: nearest
            ? `اللقطة ${cleanSnapshotId} غير متاحة. أقرب لقطة هي ${nearest.id}.`
            : `اللقطة ${cleanSnapshotId} غير موجودة.`,
          nearestSnapshot: nearest ? { id: nearest.id, agent: nearest.agent, createdAt: nearest.createdAt } : null,
          availableRange:
            oldestAvailable && latestAvailable
              ? { oldestId: oldestAvailable.id, latestId: latestAvailable.id, totalAvailable: state.snapshots.size }
              : null
        });
      }
    }

    const restoredFiles = structuredClone(targetSnapshot.files || {});
    const allPaths = Array.from(new Set([...Object.keys(state.files || {}), ...Object.keys(restoredFiles)]));
    const revertChanges = allPaths
      .map((filePath) => {
        const diff = buildUnifiedDiff(filePath, state.files?.[filePath] ?? "", restoredFiles[filePath] ?? "");
        return diff ? { file: filePath, direction: "revert", fromSnapshot: targetSnapshot.id, diff } : null;
      })
      .filter(Boolean);

    if (syncDisk) {
      for (const filePath of allPaths) {
        const safePath = resolveSafeWorkspacePath(workspaceDir, filePath);
        if (Object.hasOwn(restoredFiles, filePath)) {
          await fs.mkdir(path.dirname(safePath), { recursive: true });
          await fs.writeFile(safePath, restoredFiles[filePath], "utf8");
        } else {
          await fs.rm(safePath, { force: true });
        }
      }
    }

    await applyRestoredSnapshotToSession(cleanSessionId, targetSnapshot.id, restoredFiles);

    return res.json({
      ok: true,
      sessionId: cleanSessionId,
      requestedSnapshotId: cleanSnapshotId,
      fallbackUsed,
      restoredSnapshot: {
        id: targetSnapshot.id,
        agent: targetSnapshot.agent,
        createdAt: targetSnapshot.createdAt
      },
      revertedFilesCount: revertChanges.length,
      changes: revertChanges,
      files: restoredFiles
    });
  } catch (error) {
    return res.status(500).json({ ok: false, error: error instanceof Error ? error.message : "خطأ." });
  }
});

// ============================================================================
// الواجهة المدمجة (تُخدم على GET /)
// ============================================================================
app.get("/", (_req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Founder Studio</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;background:#0d0f14;color:#f3f4f6;margin:0;padding:16px}
    .box{max-width:720px;margin:auto;background:#161a22;border:1px solid #262c3a;border-radius:12px;padding:16px}
    row, .row{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px}
    input,select,textarea,button{border-radius:8px;border:1px solid #30384b;background:#0d0f14;color:#fff;padding:10px;font-size:14px}
    textarea{width:100%;min-height:84px;box-sizing:border-box}
    button{background:#8b1e24;border-color:#a6262d;cursor:pointer;font-weight:600}
    button.sec{background:#222836;border-color:#353e52}
    pre{background:#090b0f;padding:12px;border-radius:8px;overflow:auto;font-size:12px;max-height:300px}
    .snap{display:flex;justify-content:space-between;align-items:center;padding:8px;border:1px solid #252b38;border-radius:8px;margin-top:6px}
  </style>
</head>
<body>
  <div class="box">
    <h2>Founder Studio</h2>
    <div class="row">
      <input id="sessionId" value="default" placeholder="sessionId" style="flex:1" />
      <select id="provider">
        <option value="mock">mock</option>
        <option value="openai">openai</option>
        <option value="openrouter">openrouter</option>
      </select>
      <select id="targetAgent">
        <option value="auto">auto</option>
        <option value="frontend">frontend</option>
        <option value="backend">backend</option>
        <option value="qa">qa</option>
      </select>
    </div>
    <textarea id="prompt" placeholder="اكتب أمر المدير التنفيذي..."></textarea>
    <div class="row" style="margin-top:10px">
      <button id="runBtn">تشغيل</button>
      <button id="syncBtn" class="sec">مزامنة اللقطات</button>
      <button id="fallbackBtn" class="sec">استرجاع أقرب لقطة</button>
    </div>
    <div id="status" style="font-size:13px;color:#cbd5e1;margin:8px 0">جاهز</div>
    <div id="snapshots"></div>
    <pre id="log"></pre>
  </div>
  <script>
    const KEY = "founder_studio_sessions_v1";
    const MAX_SNAPS = 30;
    const readStore = () => {
      try { return JSON.parse(localStorage.getItem(KEY)) || { activeSessionId:"default", sessions:{} }; }
      catch { return { activeSessionId:"default", sessions:{} }; }
    };
    const writeStore = (s) => localStorage.setItem(KEY, JSON.stringify(s));
    const log = (v) => { document.getElementById("log").textContent = typeof v === "string" ? v : JSON.stringify(v, null, 2); };
    const setStatus = (t) => { document.getElementById("status").textContent = t; };

    async function syncSessionSnapshots(sessionId) {
      const res = await fetch("/api/snapshots?sessionId=" + encodeURIComponent(sessionId));
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "فشل المزامنة");
      const store = readStore();
      const cur = store.sessions[sessionId] || { id: sessionId, snapshots: [], activeSnapshotId: null };
      const snaps = (data.snapshots || []).slice(0, MAX_SNAPS);
      cur.snapshots = snaps;
      if (!cur.activeSnapshotId && snaps[0]) cur.activeSnapshotId = snaps[0].id;
      store.sessions[sessionId] = cur;
      writeStore(store);
      renderSnapshots(cur);
      return cur;
    }

    async function clientRunFounder({ sessionId, provider, targetAgent, prompt }) {
      const res = await fetch("/api/founder-run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, provider, targetAgent, prompt })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "فشل التنفيذ");
      const store = readStore();
      const cur = store.sessions[sessionId] || { id: sessionId, snapshots: [], activeSnapshotId: null };
      cur.files = data.updatedFiles || {};
      cur.activeSnapshotId = data.snapshot?.id || cur.activeSnapshotId;
      store.sessions[sessionId] = cur;
      writeStore(store);
      await syncSessionSnapshots(sessionId);
      return data;
    }

    async function clientRollback(sessionId, snapshotId, autoFallbackToNearest = false) {
      const res = await fetch("/api/rollback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, snapshotId, autoFallbackToNearest })
      });
      const data = await res.json();
      if (res.status === 404 && data.code === "SNAPSHOT_PRUNED_OR_MISSING") {
        setStatus(data.error);
        return data;
      }
      if (!res.ok || !data.ok) throw new Error(data.error || "فشل التراجع");
      const store = readStore();
      const cur = store.sessions[sessionId] || { id: sessionId, snapshots: [], activeSnapshotId: null };
      cur.files = data.files || {};
      cur.activeSnapshotId = data.restoredSnapshot?.id || snapshotId;
      store.sessions[sessionId] = cur;
      writeStore(store);
      renderSnapshots(cur);
      return data;
    }

    function renderSnapshots(session) {
      const wrap = document.getElementById("snapshots");
      const snaps = session.snapshots || [];
      wrap.innerHTML = snaps.map(s => {
        const active = s.id === session.activeSnapshotId ? " (نشطة)" : "";
        return '<div class="snap"><span>' + s.id + active + '</span><button class="sec" onclick="onRollback(\\'' + s.id + '\\')">تراجع</button></div>';
      }).join("");
    }

    window.onRollback = async (snapId) => {
      const sid = document.getElementById("sessionId").value.trim() || "default";
      try { log(await clientRollback(sid, snapId, false)); setStatus("تم التراجع إلى " + snapId); }
      catch (e) { setStatus(e.message); }
    };

    document.getElementById("runBtn").onclick = async () => {
      const sid = document.getElementById("sessionId").value.trim() || "default";
      try {
        setStatus("جاري التنفيذ...");
        const out = await clientRunFounder({
          sessionId: sid,
          provider: document.getElementById("provider").value,
          targetAgent: document.getElementById("targetAgent").value,
          prompt: document.getElementById("prompt").value
        });
        log(out);
        setStatus("تم الحفظ: " + out.snapshot.id);
      } catch (e) { setStatus(e.message); }
    };

    document.getElementById("syncBtn").onclick = async () => {
      const sid = document.getElementById("sessionId").value.trim() || "default";
      try { log(await syncSessionSnapshots(sid)); setStatus("تمت المزامنة"); }
      catch (e) { setStatus(e.message); }
    };

    document.getElementById("fallbackBtn").onclick = async () => {
      const sid = document.getElementById("sessionId").value.trim() || "default";
      const cur = readStore().sessions[sid];
      const target = cur?.activeSnapshotId || cur?.snapshots?.[0]?.id;
      if (!target) return setStatus("لا توجد لقطة للرجوع إليها");
      try { log(await clientRollback(sid, target, true)); setStatus("تم الاسترجاع"); }
      catch (e) { setStatus(e.message); }
    };

    syncSessionSnapshots(document.getElementById("sessionId").value.trim() || "default").catch(() => {});
  </script>
</body>
</html>`);
});

app.listen(PORT, () => {
  console.log(`[founder-studio] listening on http://localhost:${PORT}`);
});
