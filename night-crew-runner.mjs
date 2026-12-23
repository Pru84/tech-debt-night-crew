import { createHash, randomUUID } from "node:crypto";
import { open, mkdir, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getUnresolvedIssues } from "./sonar-client.mjs";
import { createNightCrewAgents, isEligibleIssue } from "./night-crew-agents.mjs";
import { runApprovedTirionFix } from "./tirion-adapter.mjs";

export const DEFAULT_POLL_INTERVAL_MS = 5 * 60 * 1_000;
export const DEFAULT_RUN_DURATION_MS = 6 * 60 * 60 * 1_000;
const MAX_CONFIGURED_DURATION_MS = 7 * 24 * 60 * 60 * 1_000;
const ISSUE_STATES = new Set([
  "queued",
  "analyst_started",
  "analyst_validated",
  "skipped_ineligible",
  "coordinator_started",
  "coordinator_decided",
  "coordinator_rejected",
  "dry_run_completed",
  "not_unresolved",
]);
const TERMINAL_ISSUE_STATES = new Set([
  "skipped_ineligible",
  "coordinator_rejected",
  "dry_run_completed",
  "not_unresolved",
]);

function parseDuration(value, fallback, name) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < 1_000 ||
    parsed > MAX_CONFIGURED_DURATION_MS
  ) {
    throw new RangeError(`${name} must be between 1000 and ${MAX_CONFIGURED_DURATION_MS} milliseconds.`);
  }
  return parsed;
}

export function readRunnerConfig(env = process.env) {
  return {
    pollIntervalMs: parseDuration(
      env.NIGHT_CREW_POLL_INTERVAL_MS,
      DEFAULT_POLL_INTERVAL_MS,
      "NIGHT_CREW_POLL_INTERVAL_MS",
    ),
    runDurationMs: parseDuration(
      env.NIGHT_CREW_RUN_DURATION_MS,
      DEFAULT_RUN_DURATION_MS,
      "NIGHT_CREW_RUN_DURATION_MS",
    ),
  };
}

function createStartingState({ now, runDurationMs, pollIntervalMs, journalSeq }) {
  return {
    version: 1,
    runId: randomUUID(),
    startedAt: now,
    deadlineAt: now + runDurationMs,
    pollIntervalMs,
    status: "starting",
    journalSeq,
    issues: {},
    lastPollAt: null,
    lastIssueCount: null,
    lastError: null,
  };
}

function validateCheckpoint(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    value.version !== 1 ||
    typeof value.runId !== "string" ||
    !Number.isFinite(value.startedAt) ||
    !Number.isFinite(value.deadlineAt) ||
    !Number.isSafeInteger(value.journalSeq) ||
    !["starting", "running", "paused", "completed"].includes(value.status) ||
    value.issues === null ||
    typeof value.issues !== "object" ||
    Array.isArray(value.issues)
  ) {
    throw new Error("Checkpoint is invalid; refusing to overwrite recovery state.");
  }
  for (const record of Object.values(value.issues)) {
    if (
      record === null ||
      typeof record !== "object" ||
      typeof record.fingerprint !== "string" ||
      !ISSUE_STATES.has(record.state) ||
      (record.decision !== null && typeof record.decision !== "boolean")
    ) {
      throw new Error("Checkpoint contains an invalid issue state.");
    }
  }
  return value;
}

function validateJournalShape(record) {
  if (
    record === null ||
    typeof record !== "object" ||
    Array.isArray(record) ||
    !Number.isSafeInteger(record.seq) ||
    record.seq < 1 ||
    typeof record.runId !== "string" ||
    record.runId.length === 0 ||
    typeof record.timestamp !== "string" ||
    !Number.isFinite(Date.parse(record.timestamp))
  ) {
    throw new Error("Journal record has an invalid envelope.");
  }

  switch (record.type) {
    case "run_started":
      if (
        !Number.isFinite(record.startedAt) ||
        !Number.isFinite(record.deadlineAt) ||
        record.deadlineAt <= record.startedAt ||
        !Number.isSafeInteger(record.pollIntervalMs) ||
        record.pollIntervalMs < 1_000
      ) {
        throw new Error("Journal run-start record is invalid.");
      }
      break;
    case "run_status":
      if (!["running", "paused", "completed"].includes(record.status)) {
        throw new Error("Journal run-status record is invalid.");
      }
      break;
    case "poll":
      if (!Number.isSafeInteger(record.issueCount) || record.issueCount < 0) {
        throw new Error("Journal poll record is invalid.");
      }
      break;
    case "issue_state":
      if (
        typeof record.issueKey !== "string" ||
        record.issueKey.length === 0 ||
        typeof record.fingerprint !== "string" ||
        !ISSUE_STATES.has(record.state) ||
        (record.decision !== null && typeof record.decision !== "boolean") ||
        (record.errorCode !== null && typeof record.errorCode !== "string")
      ) {
        throw new Error("Journal issue-state record is invalid.");
      }
      break;
    case "error":
      if (
        (record.issueKey !== null && typeof record.issueKey !== "string") ||
        typeof record.stage !== "string" ||
        typeof record.errorCode !== "string"
      ) {
        throw new Error("Journal error record is invalid.");
      }
      break;
    default:
      throw new Error("Journal contains an unknown event type.");
  }
}

async function readJournal(journalPath) {
  let bytes;
  try {
    bytes = await readFile(journalPath);
  } catch (error) {
    if (error.code === "ENOENT") {
      return { records: [], incompleteTailBytes: 0, needsSeparator: false };
    }
    throw error;
  }
  if (bytes.length === 0) {
    return { records: [], incompleteTailBytes: 0, needsSeparator: false };
  }

  const hasFinalNewline = bytes[bytes.length - 1] === 10;
  const text = bytes.toString("utf8");
  const lines = text.split("\n");
  if (hasFinalNewline) lines.pop();
  const records = [];
  let activeRunId = null;
  let activeRunStatus = null;
  const seenRunIds = new Set();
  let incompleteTailBytes = 0;
  let needsSeparator = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.length === 0) {
      throw new Error("Journal contains an empty complete record.");
    }

    let record;
    try {
      record = JSON.parse(line);
    } catch {
      if (!hasFinalNewline && index === lines.length - 1) {
        const lastNewline = bytes.lastIndexOf(10);
        incompleteTailBytes = bytes.length - (lastNewline + 1);
        break;
      }
      throw new Error("Journal contains malformed complete JSON.");
    }
    validateJournalShape(record);

    const expectedSequence = records.length + 1;
    if (record.seq !== expectedSequence) {
      throw new Error("Journal sequence numbers are duplicated, missing, or out of order.");
    }

    if (record.type === "run_started") {
      const startingFirstRun = activeRunId === null;
      const startingNextRun =
        activeRunStatus === "completed" && record.runId !== activeRunId;
      if (
        (!startingFirstRun && !startingNextRun) ||
        seenRunIds.has(record.runId)
      ) {
        throw new Error("Journal contains inconsistent run identifiers.");
      }
      activeRunId = record.runId;
      activeRunStatus = "running";
      seenRunIds.add(record.runId);
    } else {
      if (activeRunStatus === "completed") {
        throw new Error("Journal contains an event after the run was completed.");
      }
      if (record.runId !== activeRunId || activeRunId === null) {
        throw new Error("Journal event does not match the active run identifier.");
      }
      if (record.type === "run_status") activeRunStatus = record.status;
    }
    records.push(record);
    if (!hasFinalNewline && index === lines.length - 1) needsSeparator = true;
  }

  return { records, incompleteTailBytes, needsSeparator };
}

function applyJournalRecord(state, record) {
  if (record.type === "run_started") {
    return {
      version: 1,
      runId: record.runId,
      startedAt: record.startedAt,
      deadlineAt: record.deadlineAt,
      pollIntervalMs: record.pollIntervalMs,
      status: "running",
      journalSeq: record.seq,
      issues: {},
      lastPollAt: null,
      lastIssueCount: null,
      lastError: null,
    };
  }

  state.journalSeq = record.seq;
  if (record.type === "run_status") {
    state.status = record.status;
  } else if (record.type === "poll") {
    state.lastPollAt = record.timestamp;
    state.lastIssueCount = record.issueCount;
  } else if (record.type === "issue_state") {
    state.issues[record.issueKey] = {
      fingerprint: record.fingerprint,
      state: record.state,
      decision: record.decision,
      errorCode: record.errorCode,
    };
  } else if (record.type === "error") {
    state.lastError = {
      timestamp: record.timestamp,
      issueKey: record.issueKey,
      stage: record.stage,
      errorCode: record.errorCode,
    };
  }
  return state;
}

async function atomicWriteJson(filePath, value) {
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(tempPath, "wx");
    await handle.writeFile(`${JSON.stringify(value)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tempPath, filePath);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

async function appendJournalRecord(journalPath, record, incompleteTailBytes, needsSeparator) {
  if (incompleteTailBytes > 0) {
    const repair = await open(journalPath, "r+");
    try {
      const fileStat = await repair.stat();
      await repair.truncate(fileStat.size - incompleteTailBytes);
      await repair.sync();
    } finally {
      await repair.close();
    }
  }

  const handle = await open(journalPath, "a");
  try {
    const separator = needsSeparator ? "\n" : "";
    await handle.writeFile(`${separator}${JSON.stringify(record)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function makeJournalRecord(event, state, seq, now) {
  const record = {
    seq,
    timestamp: new Date(now()).toISOString(),
    runId: state.runId,
    type: event.type,
  };
  if (event.type === "run_started") {
    record.startedAt = state.startedAt;
    record.deadlineAt = state.deadlineAt;
    record.pollIntervalMs = state.pollIntervalMs;
  } else if (event.type === "run_status") {
    record.status = event.status;
  } else if (event.type === "poll") {
    record.issueCount = event.issueCount;
  } else if (event.type === "issue_state") {
    record.issueKey = event.issueKey;
    record.fingerprint = event.fingerprint;
    record.state = event.state;
    record.decision = event.decision ?? null;
    record.errorCode = event.errorCode ?? null;
  } else if (event.type === "error") {
    record.issueKey = event.issueKey ?? null;
    record.stage = event.stage;
    record.errorCode = event.errorCode;
  } else {
    throw new TypeError("Unsupported journal event type.");
  }
  validateJournalShape(record);
  return record;
}

export async function createCheckpointStore({
  runDir,
  runDurationMs = DEFAULT_RUN_DURATION_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  now = Date.now,
} = {}) {
  if (!Number.isSafeInteger(runDurationMs) || runDurationMs < 1_000) {
    throw new RangeError("runDurationMs must be at least 1000ms.");
  }
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1_000) {
    throw new RangeError("pollIntervalMs must be at least 1000ms.");
  }

  await mkdir(runDir, { recursive: true });
  const checkpointPath = path.join(runDir, "checkpoint.json");
  const journalPath = path.join(runDir, "execution.jsonl");
  const {
    records,
    incompleteTailBytes: initialTailBytes,
    needsSeparator: initialNeedsSeparator,
  } = await readJournal(journalPath);
  let checkpoint;
  try {
    checkpoint = validateCheckpoint(JSON.parse(await readFile(checkpointPath, "utf8")));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  let replayedState = null;
  for (const record of records) {
    replayedState = applyJournalRecord(replayedState, record);
  }

  if (checkpoint && checkpoint.journalSeq > records.length) {
    throw new Error("Checkpoint is ahead of the journal; refusing unsafe recovery.");
  }
  if (checkpoint && checkpoint.journalSeq > 0) {
    const checkpointRecord = records[checkpoint.journalSeq - 1];
    const startingNextRun =
      checkpoint.status === "starting" &&
      checkpoint.journalSeq === records.length &&
      checkpointRecord.type === "run_status" &&
      checkpointRecord.status === "completed";
    if (!startingNextRun && checkpointRecord.runId !== checkpoint.runId) {
      throw new Error("Checkpoint and journal run identifiers disagree.");
    }
  }

  let state;
  let needsRunStartedEvent = false;
  const checkpointIsNewUnloggedRun =
    checkpoint?.status === "starting" &&
    checkpoint.journalSeq === records.length &&
    (records.length === 0 || replayedState?.status === "completed");

  if (checkpointIsNewUnloggedRun) {
    state = structuredClone(checkpoint);
    needsRunStartedEvent = true;
  } else if (replayedState) {
    state = replayedState;
  } else if (checkpoint) {
    if (checkpoint.status !== "starting" || checkpoint.journalSeq !== 0) {
      throw new Error("Checkpoint has no journal records for its saved state.");
    }
    state = structuredClone(checkpoint);
    needsRunStartedEvent = true;
  } else {
    state = createStartingState({
      now: now(),
      runDurationMs,
      pollIntervalMs,
      journalSeq: 0,
    });
    needsRunStartedEvent = true;
  }

  if (state.status === "completed") {
    state = createStartingState({
      now: now(),
      runDurationMs,
      pollIntervalMs,
      journalSeq: records.length,
    });
    needsRunStartedEvent = true;
  }

  await atomicWriteJson(checkpointPath, state);
  let nextSequence = records.length + 1;
  let incompleteTailBytes = initialTailBytes;
  let needsSeparator = initialNeedsSeparator;

  const store = {
    checkpointPath,
    journalPath,
    snapshot: () => structuredClone(state),
    async record(event) {
      const record = makeJournalRecord(event, state, nextSequence, now);
      await appendJournalRecord(journalPath, record, incompleteTailBytes, needsSeparator);
      incompleteTailBytes = 0;
      needsSeparator = false;
      nextSequence += 1;
      state = applyJournalRecord(structuredClone(state), record);
      await atomicWriteJson(checkpointPath, state);
      return structuredClone(state);
    },
    recordIssueState(issueKey, fingerprint, issueState, decision = null, errorCode = null) {
      return this.record({
        type: "issue_state",
        issueKey,
        fingerprint,
        state: issueState,
        decision,
        errorCode,
      });
    },
    recordError(issueKey, stage, errorCode) {
      return this.record({ type: "error", issueKey, stage, errorCode });
    },
    recordRunStatus(status) {
      return this.record({ type: "run_status", status });
    },
    recordPoll(issueCount) {
      return this.record({ type: "poll", issueCount });
    },
  };

  if (needsRunStartedEvent) await store.record({ type: "run_started" });
  return store;
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

export async function acquireRunnerLock(lockPath, {
  pid = process.pid,
  now = Date.now,
  isProcessAlive = processIsAlive,
} = {}) {
  await mkdir(path.dirname(lockPath), { recursive: true });
  const token = randomUUID();
  let handle;
  let created = false;
  try {
    handle = await open(lockPath, "wx");
    created = true;
    await handle.writeFile(`${JSON.stringify({ pid, token, createdAt: now() })}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    if (error.code !== "EEXIST") {
      if (created) await unlink(lockPath).catch(() => {});
      throw error;
    }

    let existing;
    try {
      existing = JSON.parse(await readFile(lockPath, "utf8"));
    } catch {
      throw new Error("Runner lock is incomplete or invalid; manual recovery is required.");
    }
    if (Number.isSafeInteger(existing.pid) && existing.pid > 0 && isProcessAlive(existing.pid)) {
      throw new Error("Another Night Crew runner is already active.");
    }
    throw new Error("A stale runner lock exists; verify the old process has exited, then remove runs/runner.lock manually.");
  }

  return {
    async release() {
      try {
        const owner = JSON.parse(await readFile(lockPath, "utf8"));
        if (owner.token === token) await unlink(lockPath);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    },
  };
}

function issueFingerprint(issue) {
  const fields = {
    key: issue.key,
    rule: issue.rule,
    severity: issue.severity,
    type: issue.type,
    message: issue.message,
    component: issue.component,
    line: issue.line,
  };
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

async function reconcileIssues(issues, store) {
  const currentKeys = new Set(issues.map((issue) => issue.key));
  for (const [issueKey, record] of Object.entries(store.snapshot().issues)) {
    if (!currentKeys.has(issueKey) && record.state !== "not_unresolved") {
      await store.recordIssueState(
        issueKey,
        record.fingerprint,
        "not_unresolved",
        record.decision,
      );
    }
  }
}

async function processIssue(issue, store, getAgents, runDryRun, signal) {
  const fingerprint = issueFingerprint(issue);
  let record = store.snapshot().issues[issue.key];
  if (!record || record.fingerprint !== fingerprint || record.state === "not_unresolved") {
    await store.recordIssueState(issue.key, fingerprint, "queued");
    record = store.snapshot().issues[issue.key];
  }
  if (record && TERMINAL_ISSUE_STATES.has(record.state)) return;

  let candidate = issue;
  if (record.state === "queued" || record.state === "analyst_started") {
    if (record.state === "queued") {
      await store.recordIssueState(issue.key, fingerprint, "analyst_started");
    }
    candidate = await getAgents().analyzeIssue(issue, signal);
    await store.recordIssueState(issue.key, fingerprint, "analyst_validated");
    record = store.snapshot().issues[issue.key];
  }

  if (record.state === "analyst_validated") {
    if (!isEligibleIssue(issue)) {
      await store.recordIssueState(issue.key, fingerprint, "skipped_ineligible");
      return;
    }
    await store.recordIssueState(issue.key, fingerprint, "coordinator_started");
    record = store.snapshot().issues[issue.key];
  }

  let decision;
  if (record.state === "coordinator_started") {
    decision = await getAgents().decideIssue(candidate, signal);
    await store.recordIssueState(
      issue.key,
      fingerprint,
      "coordinator_decided",
      decision.sendForFix,
    );
    record = store.snapshot().issues[issue.key];
  } else if (record.state === "coordinator_decided") {
    decision = { sendForFix: record.decision };
  } else if (record.state === "coordinator_rejected" || record.state === "dry_run_completed") {
    return;
  } else {
    throw new Error("Checkpoint contains an unsupported issue processing state.");
  }

  if (!decision.sendForFix) {
    await store.recordIssueState(issue.key, fingerprint, "coordinator_rejected", false);
    return;
  }
  const result = await runDryRun({ issue: candidate, decision }, { dryRun: true });
  if (result?.dryRun !== true || result.liveExecutionEnabled !== false) {
    throw new Error("Tirion adapter did not confirm dry-run-only behavior.");
  }
  await store.recordIssueState(issue.key, fingerprint, "dry_run_completed", true);
}

function sleep(delayMs, signal) {
  if (signal.aborted || delayMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, delayMs);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function installShutdownHandlers(controller, externalSignal, installProcessHandlers) {
  const onShutdown = () => controller.abort();
  const signals = installProcessHandlers ? ["SIGINT", "SIGTERM"] : [];
  for (const name of signals) process.on(name, onShutdown);
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onShutdown, { once: true });
  }
  return () => {
    for (const name of signals) process.removeListener(name, onShutdown);
    externalSignal?.removeEventListener("abort", onShutdown);
  };
}

export async function runNightCrew(options = {}) {
  const config = readRunnerConfig(options.env ?? process.env);
  const runDir = path.resolve(options.runDir ?? path.join(process.cwd(), "runs"));
  const pollIntervalMs = options.pollIntervalMs ?? config.pollIntervalMs;
  const runDurationMs = options.runDurationMs ?? config.runDurationMs;
  const now = options.now ?? Date.now;
  const wait = options.sleep ?? sleep;
  const report = options.report ?? console.log;
  const dependencies = options.dependencies ?? {};
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1_000) {
    throw new RangeError("pollIntervalMs must be at least 1000ms.");
  }
  if (!Number.isSafeInteger(runDurationMs) || runDurationMs < 1_000) {
    throw new RangeError("runDurationMs must be at least 1000ms.");
  }

  const lock = await acquireRunnerLock(path.join(runDir, "runner.lock"), { now });
  const controller = new AbortController();
  const removeShutdownHandlers = installShutdownHandlers(
    controller,
    options.signal,
    options.handleProcessSignals !== false,
  );
  let store;
  let agents;

  try {
    store = await createCheckpointStore({ runDir, runDurationMs, pollIntervalMs, now });
    let state = store.snapshot();
    if (state.deadlineAt <= now()) {
      await store.recordRunStatus("completed");
      return { status: "completed", runId: state.runId, deadlineAt: state.deadlineAt };
    }
    if (state.status !== "running") await store.recordRunStatus("running");

    const getIssues = dependencies.getIssues ?? getUnresolvedIssues;
    const createAgents = dependencies.createAgents ?? createNightCrewAgents;
    const runDryRun = dependencies.runDryRun ?? runApprovedTirionFix;
    const getAgents = () => {
      if (!agents) agents = createAgents();
      return agents;
    };

    while (!controller.signal.aborted && now() < state.deadlineAt) {
      let issues;
      try {
        issues = await getIssues();
        if (!Array.isArray(issues)) throw new Error("Invalid Sonar issues result.");
      } catch {
        await store.recordError(null, "sonar_poll", "sonar_poll_failed");
        if (controller.signal.aborted) break;
        await wait(Math.max(0, Math.min(pollIntervalMs, state.deadlineAt - now())), controller.signal);
        state = store.snapshot();
        continue;
      }
      if (controller.signal.aborted) break;

      await store.recordPoll(issues.length);
      await reconcileIssues(issues, store);
      if (issues.length === 0) {
        report("No open issues; nothing to process");
      } else {
        for (const issue of issues) {
          if (controller.signal.aborted) break;
          try {
            await processIssue(issue, store, getAgents, runDryRun, controller.signal);
          } catch {
            await store.recordError(
              typeof issue?.key === "string" ? issue.key : null,
              "issue_processing",
              controller.signal.aborted ? "processing_interrupted" : "issue_processing_failed",
            );
            if (controller.signal.aborted) break;
          }
        }
      }
      if (controller.signal.aborted) break;
      const remainingMs = state.deadlineAt - now();
      if (remainingMs <= 0) break;
      await wait(Math.min(pollIntervalMs, remainingMs), controller.signal);
      state = store.snapshot();
    }

    state = store.snapshot();
    const status = now() >= state.deadlineAt ? "completed" : "paused";
    await store.recordRunStatus(status);
    return { status, runId: state.runId, deadlineAt: state.deadlineAt };
  } catch (error) {
    if (store) await store.recordError(null, "runner", "runner_failed").catch(() => {});
    throw error;
  } finally {
    try {
      if (store?.snapshot().status === "running") {
        const state = store.snapshot();
        await store.recordRunStatus(now() >= state.deadlineAt ? "completed" : "paused");
      }
    } finally {
      removeShutdownHandlers();
      await lock.release();
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runNightCrew().catch(() => {
    console.error("Night Crew runner stopped; see runs/execution.jsonl for safe error records.");
    process.exitCode = 1;
  });
}
