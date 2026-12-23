import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  acquireRunnerLock,
  createCheckpointStore,
  runNightCrew,
} from "./night-crew-runner.mjs";

async function temporaryRunDir(t) {
  const runDir = await mkdtemp(path.join(os.tmpdir(), "night-crew-test-"));
  t.after(async () => rm(runDir, { recursive: true, force: true }));
  return runDir;
}

const baseStoreOptions = (runDir, now = () => 1_000_000) => ({
  runDir,
  runDurationMs: 6 * 60 * 60 * 1_000,
  pollIntervalMs: 5 * 60 * 1_000,
  now,
});

const issue = (key) => ({
  key,
  rule: "javascript:S1481",
  severity: "MINOR",
  type: "CODE_SMELL",
  message: "Remove the unused local variable.",
  component: "demo:sample-math.js",
  line: 3,
});

test("replays journal events newer than the checkpoint without resetting the deadline", async (t) => {
  const runDir = await temporaryRunDir(t);
  const store = await createCheckpointStore(baseStoreOptions(runDir));
  const oldCheckpoint = await readFile(store.checkpointPath, "utf8");
  const originalDeadline = store.snapshot().deadlineAt;

  await store.recordIssueState("ISSUE-1", "fingerprint", "analyst_started");
  await writeFile(store.checkpointPath, oldCheckpoint, "utf8");

  const recovered = await createCheckpointStore({
    ...baseStoreOptions(runDir, () => 9_000_000),
    runDurationMs: 60 * 60 * 1_000,
  });
  assert.equal(recovered.snapshot().deadlineAt, originalDeadline);
  assert.equal(recovered.snapshot().issues["ISSUE-1"].state, "analyst_started");
});

test("ignores only an incomplete final fragment and truncates it before appending", async (t) => {
  const runDir = await temporaryRunDir(t);
  const store = await createCheckpointStore(baseStoreOptions(runDir));
  await appendFile(store.journalPath, '{"seq":2,"runId":');

  const recovered = await createCheckpointStore(baseStoreOptions(runDir));
  assert.equal(recovered.snapshot().journalSeq, 1);
  await recovered.recordPoll(0);

  const records = (await readFile(recovered.journalPath, "utf8"))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(records.map((record) => record.seq), [1, 2]);
  assert.equal(records[1].type, "poll");
});

test("preserves a valid final JSONL record without a newline before appending", async (t) => {
  const runDir = await temporaryRunDir(t);
  const store = await createCheckpointStore(baseStoreOptions(runDir));
  const originalText = await readFile(store.journalPath, "utf8");
  const originalRecord = JSON.parse(originalText.trimEnd());
  await writeFile(store.journalPath, originalText.slice(0, -1), "utf8");

  const recovered = await createCheckpointStore(baseStoreOptions(runDir));
  await recovered.recordPoll(0);

  const records = (await readFile(recovered.journalPath, "utf8"))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(records[0], originalRecord);
  assert.deepEqual(records.map((record) => record.seq), [1, 2]);
  assert.equal(records[1].type, "poll");
});

test("rejects an event before the first run_started record", async (t) => {
  const runDir = await temporaryRunDir(t);
  const store = await createCheckpointStore(baseStoreOptions(runDir));
  await writeFile(
    store.journalPath,
    `${JSON.stringify({
      seq: 1,
      timestamp: new Date(1_000_000).toISOString(),
      runId: "run-before-start",
      type: "poll",
      issueCount: 0,
    })}\n`,
    "utf8",
  );
  await assert.rejects(
    createCheckpointStore(baseStoreOptions(runDir)),
    /active run identifier/,
  );
});

test("accepts a new run_started after completion and resets issue state", async (t) => {
  const runDir = await temporaryRunDir(t);
  const store = await createCheckpointStore(baseStoreOptions(runDir));
  const firstRunId = store.snapshot().runId;
  await store.recordIssueState("ISSUE-OLD", "fingerprint", "analyst_started");
  await store.recordRunStatus("completed");
  const secondRunId = "new-run-after-completion";
  const startedAt = 2_000_000;
  await appendFile(
    store.journalPath,
    `${JSON.stringify({
      seq: 4,
      timestamp: new Date(startedAt).toISOString(),
      runId: secondRunId,
      type: "run_started",
      startedAt,
      deadlineAt: startedAt + 6_000_000,
      pollIntervalMs: 300_000,
    })}\n`,
  );

  const recovered = await createCheckpointStore(baseStoreOptions(runDir));
  assert.notEqual(recovered.snapshot().runId, firstRunId);
  assert.equal(recovered.snapshot().runId, secondRunId);
  assert.equal(recovered.snapshot().status, "running");
  assert.deepEqual(recovered.snapshot().issues, {});
});

test("rejects a poll after a run is completed", async (t) => {
  const runDir = await temporaryRunDir(t);
  const store = await createCheckpointStore(baseStoreOptions(runDir));
  const runId = store.snapshot().runId;
  await store.recordRunStatus("completed");
  await appendFile(
    store.journalPath,
    `${JSON.stringify({
      seq: 3,
      timestamp: new Date(1_000_000).toISOString(),
      runId,
      type: "poll",
      issueCount: 0,
    })}\n`,
  );
  await assert.rejects(
    createCheckpointStore(baseStoreOptions(runDir)),
    /after the run was completed/,
  );
});

test("fails closed on malformed newline-terminated JSON", async (t) => {
  const runDir = await temporaryRunDir(t);
  const store = await createCheckpointStore(baseStoreOptions(runDir));
  await appendFile(store.journalPath, "{not-json}\n");
  await assert.rejects(
    createCheckpointStore(baseStoreOptions(runDir)),
    /malformed complete JSON/,
  );
});

test("fails closed on duplicate journal sequence numbers", async (t) => {
  const runDir = await temporaryRunDir(t);
  const store = await createCheckpointStore(baseStoreOptions(runDir));
  await store.recordPoll(0);
  const records = (await readFile(store.journalPath, "utf8"))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  records[1].seq = 1;
  await writeFile(store.journalPath, `${records.map(JSON.stringify).join("\n")}\n`);
  await assert.rejects(
    createCheckpointStore(baseStoreOptions(runDir)),
    /sequence numbers/,
  );
});

test("fails closed on a genuinely decreasing journal sequence number", async (t) => {
  const runDir = await temporaryRunDir(t);
  const store = await createCheckpointStore(baseStoreOptions(runDir));
  await store.recordPoll(0);
  await store.recordPoll(1);
  const records = (await readFile(store.journalPath, "utf8"))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  records[2].seq = 1;
  await writeFile(store.journalPath, `${records.map(JSON.stringify).join("\n")}\n`);
  await assert.rejects(
    createCheckpointStore(baseStoreOptions(runDir)),
    /sequence numbers/,
  );
});

test("fails closed when a journal event uses an inconsistent runId", async (t) => {
  const runDir = await temporaryRunDir(t);
  const store = await createCheckpointStore(baseStoreOptions(runDir));
  await store.recordPoll(0);
  const records = (await readFile(store.journalPath, "utf8"))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  records[1].runId = "different-run";
  await writeFile(store.journalPath, `${records.map(JSON.stringify).join("\n")}\n`);
  await assert.rejects(
    createCheckpointStore(baseStoreOptions(runDir)),
    /run identifier/,
  );
});

test("does not automatically remove a stale lock", async (t) => {
  const runDir = await temporaryRunDir(t);
  const lockPath = path.join(runDir, "runner.lock");
  await writeFile(lockPath, JSON.stringify({ pid: 999_999, token: "old", createdAt: 0 }));

  await assert.rejects(
    acquireRunnerLock(lockPath, { isProcessAlive: () => false }),
    /stale runner lock/,
  );
  assert.equal(JSON.parse(await readFile(lockPath, "utf8")).token, "old");
});

test("two simultaneous runner starts cannot both acquire the lock", async (t) => {
  const runDir = await temporaryRunDir(t);
  const shutdown = new AbortController();
  let markPollingStarted;
  const pollingStarted = new Promise((resolve) => {
    markPollingStarted = resolve;
  });
  let finishPolling;
  const pollResult = new Promise((resolve) => {
    finishPolling = resolve;
  });

  const firstRun = runNightCrew({
    runDir,
    pollIntervalMs: 1_000,
    runDurationMs: 6_000,
    now: () => 1_000_000,
    signal: shutdown.signal,
    handleProcessSignals: false,
    report: () => {},
    dependencies: {
      getIssues: () => {
        markPollingStarted();
        return pollResult;
      },
      createAgents: () => {
        throw new Error("Agents must not be created for an interrupted empty poll.");
      },
    },
  });

  await pollingStarted;
  await assert.rejects(
    runNightCrew({
      runDir,
      pollIntervalMs: 1_000,
      runDurationMs: 6_000,
      handleProcessSignals: false,
      dependencies: { getIssues: async () => [] },
    }),
    /already active/,
  );
  shutdown.abort();
  finishPolling([]);
  assert.equal((await firstRun).status, "paused");
});

test("processes issues serially and keeps the Tirion path dry-run only", async (t) => {
  const runDir = await temporaryRunDir(t);
  let clock = 2_000_000;
  let activeCalls = 0;
  let maximumActiveCalls = 0;
  const sequence = [];
  const result = await runNightCrew({
    runDir,
    pollIntervalMs: 1_000,
    runDurationMs: 1_000,
    now: () => clock,
    sleep: async (milliseconds) => {
      clock += milliseconds;
    },
    handleProcessSignals: false,
    report: () => {},
    dependencies: {
      getIssues: async () => [issue("ISSUE-A"), issue("ISSUE-B")],
      createAgents: () => ({
        async analyzeIssue(candidate) {
          activeCalls += 1;
          maximumActiveCalls = Math.max(maximumActiveCalls, activeCalls);
          sequence.push(`analyst:${candidate.key}`);
          await Promise.resolve();
          activeCalls -= 1;
          return candidate;
        },
        async decideIssue(candidate) {
          activeCalls += 1;
          maximumActiveCalls = Math.max(maximumActiveCalls, activeCalls);
          sequence.push(`coordinator:${candidate.key}`);
          await Promise.resolve();
          activeCalls -= 1;
          return { sendForFix: true, reason: "Low-risk code smell." };
        },
      }),
      runDryRun: async () => ({ dryRun: true, liveExecutionEnabled: false }),
    },
  });

  assert.equal(result.status, "completed");
  assert.equal(maximumActiveCalls, 1);
  assert.deepEqual(sequence, [
    "analyst:ISSUE-A",
    "coordinator:ISSUE-A",
    "analyst:ISSUE-B",
    "coordinator:ISSUE-B",
  ]);
});

test("reports zero issues and does not create or invoke agents", async (t) => {
  const runDir = await temporaryRunDir(t);
  let clock = 3_000_000;
  let pollCount = 0;
  const messages = [];
  const result = await runNightCrew({
    runDir,
    pollIntervalMs: 1_000,
    runDurationMs: 2_000,
    now: () => clock,
    sleep: async (milliseconds) => {
      clock += milliseconds;
    },
    handleProcessSignals: false,
    report: (message) => messages.push(message),
    dependencies: {
      getIssues: async () => {
        pollCount += 1;
        return [];
      },
      createAgents: () => {
        throw new Error("No agents should be created when there are no issues.");
      },
    },
  });

  assert.equal(result.status, "completed");
  assert.equal(pollCount, 2);
  assert.deepEqual(messages, [
    "No open issues; nothing to process",
    "No open issues; nothing to process",
  ]);
});

test("graceful shutdown preserves an in-progress issue state and releases the lock", async (t) => {
  const runDir = await temporaryRunDir(t);
  const shutdown = new AbortController();
  const result = await runNightCrew({
    runDir,
    pollIntervalMs: 1_000,
    runDurationMs: 10_000,
    now: () => 4_000_000,
    signal: shutdown.signal,
    handleProcessSignals: false,
    report: () => {},
    dependencies: {
      getIssues: async () => [issue("ISSUE-STOP")],
      createAgents: () => ({
        async analyzeIssue() {
          shutdown.abort();
          throw new Error("Interrupted analysis.");
        },
        async decideIssue() {
          throw new Error("Coordinator should not run after shutdown.");
        },
      }),
      runDryRun: async () => {
        throw new Error("Tirion must remain disabled in this test.");
      },
    },
  });

  assert.equal(result.status, "paused");
  const checkpoint = JSON.parse(await readFile(path.join(runDir, "checkpoint.json"), "utf8"));
  assert.equal(checkpoint.issues["ISSUE-STOP"].state, "analyst_started");
  await assert.rejects(readFile(path.join(runDir, "runner.lock")), { code: "ENOENT" });
});
