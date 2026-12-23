import { createProviderFromModel } from "@future-agi/omega-core";
import { agent, createOmega } from "@future-agi/omega-sdk";

const timeoutMs = 120_000;
const candidateIssue = {
  issueKey: "SMOKE-001",
  rule: "typescript:S1481",
  type: "CODE_SMELL",
  severity: "MINOR",
  message: "Remove this unused local variable.",
  file: "src/example.ts",
  securitySensitive: false,
  changeScope: "single-line",
};

const provider = createProviderFromModel("ollama:qwen2.5:1.5b");
const candidateIssueSchema = {
  type: "object",
  properties: {
    issueKey: { type: "string", minLength: 1 },
    rule: { type: "string", minLength: 1 },
    type: { type: "string", minLength: 1 },
    severity: { type: "string", minLength: 1 },
    message: { type: "string", minLength: 1 },
    file: { type: "string", minLength: 1 },
    securitySensitive: { type: "boolean" },
    changeScope: { type: "string", minLength: 1 },
  },
  required: [
    "issueKey",
    "rule",
    "type",
    "severity",
    "message",
    "file",
    "securitySensitive",
    "changeScope",
  ],
  additionalProperties: false,
};

const issueAnalyst = agent({
  id: "sonar-issue-analyst",
  name: "Sonar Issue Analyst",
  instructions: [
    "You are given a mock SonarQube issue for this local collaboration test.",
    "Return the issue as a structured candidate with all supplied fields unchanged.",
    "Do not connect to SonarQube or suggest that you queried it.",
  ].join(" "),
  model: provider.id,
  output: candidateIssueSchema,
});

const fixCoordinator = agent({
  id: "fix-coordinator",
  name: "Fix Coordinator",
  instructions: [
    "You receive a structured candidate issue from the Sonar Issue Analyst.",
    "Decide whether it is safe to send for fixing; do not perform or delegate any fix.",
    "Only approve a narrow, straightforward code-quality issue that is not security-sensitive.",
    "Set sendForFix to false when information is missing, the issue is risky, or it is security-related.",
    "Return a short reason for your decision.",
  ].join(" "),
  model: provider.id,
  output: {
    type: "object",
    properties: {
      sendForFix: { type: "boolean" },
      reason: { type: "string", minLength: 1 },
    },
    required: ["sendForFix", "reason"],
    additionalProperties: false,
  },
});

const app = createOmega({
  agents: [issueAnalyst, fixCoordinator],
  providers: [provider],
});

try {
  const analystResult = await app.runJson(
    issueAnalyst.spec.id,
    `Normalize this mock issue into the candidate schema for the Fix Coordinator:\n${JSON.stringify(candidateIssue)}`,
    { signal: AbortSignal.timeout(timeoutMs) },
  );
  const candidateForCoordinator = analystResult.value;

  const coordinatorResult = await app.runJson(
    fixCoordinator.spec.id,
    `Review this structured candidate issue and decide whether it is safe to send for fixing. Do not make a fix. Candidate JSON:\n${JSON.stringify(candidateForCoordinator)}`,
    { signal: AbortSignal.timeout(timeoutMs) },
  );

  const decision = coordinatorResult.value;
  const analystInvokedSuccessfully =
    analystResult.run.agentId === issueAnalyst.spec.id &&
    analystResult.validation.passed &&
    typeof candidateForCoordinator.issueKey === "string";
  const coordinatorInvokedSuccessfully =
    coordinatorResult.run.agentId === fixCoordinator.spec.id &&
    coordinatorResult.validation.passed &&
    typeof decision.sendForFix === "boolean" &&
    typeof decision.reason === "string" &&
    decision.reason.trim().length > 0;

  console.log("Analyst agent id:", analystResult.run.agentId);
  console.log("Analyst candidate:", JSON.stringify(candidateForCoordinator));
  console.log("Analyst response validated:", analystResult.validation.passed);
  console.log("Fix Coordinator agent id:", coordinatorResult.run.agentId);
  console.log("Coordinator decision:", JSON.stringify(decision));
  console.log("Coordinator response validated:", coordinatorResult.validation.passed);
  console.log(
    "Sequential collaboration successful:",
    analystInvokedSuccessfully && coordinatorInvokedSuccessfully,
  );

  if (!analystInvokedSuccessfully || !coordinatorInvokedSuccessfully) {
    throw new Error("The Analyst-to-Coordinator collaboration did not return valid structured results.");
  }
} catch (error) {
  console.error("Agent collaboration smoke test failed:", error);
  process.exitCode = 1;
}
