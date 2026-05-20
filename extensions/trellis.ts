import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { isAbsolute, join, normalize, resolve } from "node:path";

export type TrellisTaskInfo = {
  title: string;
  status: string;
  priority: string;
  developer: string;
  activeTaskCount: number;
};

type TaskJson = {
  title?: unknown;
  name?: unknown;
  status?: unknown;
  priority?: unknown;
};

type RuntimeSessionJson = {
  current_task?: unknown;
};

async function readText(path: string): Promise<string> {
  try {
    return (await readFile(path, "utf8")).trim();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("ENOENT") || message.includes("EACCES") || message.includes("EPERM")) {
      return "";
    }

    console.warn(`[pi-statusline] Failed to read Trellis file ${path}: ${message}`);
    return "";
  }
}

async function readJson<T extends object>(path: string): Promise<T | null> {
  const text = await readText(path);
  if (!text) {
    return null;
  }

  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function asString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

function parentOf(path: string): string | null {
  const parent = resolve(path, "..");
  return parent === path ? null : parent;
}

async function pathExists(path: string): Promise<boolean> {
  return (await readText(path)) !== "";
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("ENOENT") || message.includes("EACCES") || message.includes("EPERM")) {
      return false;
    }

    console.warn(`[pi-statusline] Failed to inspect Trellis path ${path}: ${message}`);
    return false;
  }
}

async function getDeveloper(trellisDir: string): Promise<string> {
  const content = await readText(join(trellisDir, ".developer"));
  if (!content) {
    return "unknown";
  }

  for (const line of content.split(/\r?\n/)) {
    if (!line.startsWith("name=")) {
      continue;
    }

    const name = line.slice("name=".length).trim();
    if (name) {
      return name;
    }
  }

  return content.split(/\r?\n/, 1)[0]?.trim() || "unknown";
}

async function countActiveTasks(trellisDir: string): Promise<number> {
  const tasksDir = join(trellisDir, "tasks");

  try {
    const entries = await readdir(tasksDir, { withFileTypes: true });
    const taskJsonChecks = entries
      .filter((entry) => entry.isDirectory() && entry.name !== "archive")
      .map((entry) => pathExists(join(tasksDir, entry.name, "task.json")));
    const existingTaskJsonFiles = await Promise.all(taskJsonChecks);
    return existingTaskJsonFiles.filter(Boolean).length;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("ENOENT") || message.includes("EACCES") || message.includes("EPERM")) {
      return 0;
    }

    console.warn(`[pi-statusline] Failed to count Trellis tasks in ${tasksDir}: ${message}`);
    return 0;
  }
}

export function normalizeTaskRef(taskRef: string): string {
  let normalized = taskRef.trim();
  if (!normalized) {
    return "";
  }

  if (isAbsolute(normalized)) {
    return normalize(normalized);
  }

  normalized = normalized.replace(/\\/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }

  if (normalized.startsWith("tasks/")) {
    return `.trellis/${normalized}`;
  }

  return normalized;
}

export function resolveTaskDir(trellisDir: string, taskRef: string): string {
  const normalizedTaskRef = normalizeTaskRef(taskRef);
  if (isAbsolute(normalizedTaskRef)) {
    return normalizedTaskRef;
  }

  const normalizedTrellisDir = normalize(trellisDir);
  if (normalizedTaskRef.startsWith(".trellis/")) {
    return resolve(normalizedTrellisDir, "..", normalizedTaskRef);
  }

  return join(normalizedTrellisDir, "tasks", normalizedTaskRef);
}

export function sanitizeContextKey(raw: string): string {
  const safe = raw.trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "");
  if (safe) {
    return safe.slice(0, 160);
  }

  return createHash("sha256").update(raw).digest("hex").slice(0, 24);
}

async function isTrellisDir(path: string): Promise<boolean> {
  return directoryExists(path);
}

async function runtimeSessionTaskRef(path: string): Promise<string> {
  const session = await readJson<RuntimeSessionJson>(path);
  if (!session) {
    return "";
  }

  return normalizeTaskRef(asString(session.current_task, ""));
}

function getEnvironmentContextKey(): string {
  const override = typeof process.env.TRELLIS_CONTEXT_ID === "string" ? process.env.TRELLIS_CONTEXT_ID.trim() : "";
  return override ? sanitizeContextKey(override) : "";
}

async function readRuntimeSessionTaskRef(trellisDir: string, contextKey: string): Promise<string> {
  if (!contextKey) {
    return "";
  }

  return runtimeSessionTaskRef(join(trellisDir, ".runtime", "sessions", `${contextKey}.json`));
}

async function readPreferredRuntimeSessionTaskRef(trellisDir: string): Promise<string> {
  const sessionsDir = join(trellisDir, ".runtime", "sessions");

  try {
    const entries = await readdir(sessionsDir, { withFileTypes: true });
    const activeSessions: { key: string; taskRef: string }[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) {
        continue;
      }

      const key = entry.name.slice(0, -".json".length);
      const taskRef = await runtimeSessionTaskRef(join(sessionsDir, entry.name));
      if (taskRef) {
        activeSessions.push({ key, taskRef });
      }
    }

    const piProcessSessions = activeSessions.filter((session) => session.key.startsWith("pi_process_"));
    if (piProcessSessions.length === 1) {
      return piProcessSessions[0].taskRef;
    }

    if (activeSessions.length === 1) {
      return activeSessions[0].taskRef;
    }

    return "";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("ENOENT") || message.includes("EACCES") || message.includes("EPERM")) {
      return "";
    }

    console.warn(`[pi-statusline] Failed to read Trellis runtime sessions in ${sessionsDir}: ${message}`);
    return "";
  }
}

async function readLegacyCurrentTaskRef(trellisDir: string): Promise<string> {
  return normalizeTaskRef(await readText(join(trellisDir, ".current-task")));
}

async function readCurrentTaskRef(trellisDir: string): Promise<string> {
  const contextKey = getEnvironmentContextKey();
  const runtimeTaskRef = await readRuntimeSessionTaskRef(trellisDir, contextKey);
  if (runtimeTaskRef) {
    return runtimeTaskRef;
  }

  const preferredRuntimeTaskRef = await readPreferredRuntimeSessionTaskRef(trellisDir);
  if (preferredRuntimeTaskRef) {
    return preferredRuntimeTaskRef;
  }

  return readLegacyCurrentTaskRef(trellisDir);
}

export async function findTrellisDir(cwd: string): Promise<string | null> {
  let current = resolve(cwd || process.cwd());

  while (true) {
    const candidate = join(current, ".trellis");
    if (await isTrellisDir(candidate)) {
      return candidate;
    }

    const parent = parentOf(current);
    if (!parent) {
      return null;
    }
    current = parent;
  }
}

export async function getCurrentTrellisTask(cwd: string): Promise<TrellisTaskInfo | null> {
  const trellisDir = await findTrellisDir(cwd);
  if (!trellisDir) {
    return null;
  }

  const taskRef = await readCurrentTaskRef(trellisDir);
  if (!taskRef) {
    return null;
  }

  const taskDir = resolveTaskDir(trellisDir, taskRef);
  const taskData = await readJson<TaskJson>(join(taskDir, "task.json"));
  if (!taskData) {
    return null;
  }

  const [developer, activeTaskCount] = await Promise.all([getDeveloper(trellisDir), countActiveTasks(trellisDir)]);

  return {
    title: asString(taskData.title, asString(taskData.name, "unknown")),
    status: asString(taskData.status, "unknown"),
    priority: asString(taskData.priority, "P2"),
    developer,
    activeTaskCount,
  };
}

export function getTrellisTaskLabel(task: TrellisTaskInfo | null | undefined): string | null {
  if (!task) {
    return null;
  }

  return [`[${task.priority}] ${task.title} (${task.status})`, task.developer, `${task.activeTaskCount} task(s)`].join(
    " · ",
  );
}
