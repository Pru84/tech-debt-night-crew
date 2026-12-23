import { createProviderFromModel } from "@future-agi/omega-core";
import { agent, createOmega } from "@future-agi/omega-sdk";
import { getUnresolvedIssues } from "./sonar-client.mjs";

const timeoutMs = 120_000;
const candidateFields = [
  "key",
  "rule",
  "severity",
  "type",
  "message",
  "component",
  "line",
];
const provider = createProviderFromModel("ollama:qwen2.5:1.5b");

const candidateIssueSchema = {
  type: "object",
  properties: {
    key: { type: "string", minLength: 1 },
    rule: { type: "string", minLength: 1 },
    severity: { type: "string", minLength: 1 },
    type: { type: "string", minLength: 1 },
    message: { type: "string", minLength: 1 },
    component: { type: "string", minLength: 1 },
    line: {
      anyOf: [{ type: "integer" }, { type: "null" }],
    },
  },
  required: candidateFields,
  additionalProperties: false,
};

const issueAnalyst = agent({
  id: "sonar-issue-analyst",
  name: "Sonar Issue Analyst",
  instructions: [
    "You receive one real unresolved SonarQube issue.",
    "Return a structured candidate containing its supplied fields unchanged.",
    "Do not invent issues or add facts not present in the input.",
  ].join(" "),
  model: provider.id,
  output: candidateIssueSchema,
});

const fixCoordinator = agent({
  id: "fix-coordinator",
  name: "Fix Coordinator",
  instructions: [
    "You receive one structured candidate issue from the Sonar Issue Analyst.",
    "Decide whether it is safe to send for fixing; do not perform or delegate any fix.",
    "Only approve a clearly low-risk CODE_SMELL with an obvious, narrow change.",
    "Reject security-related issues, bugs, risky changes, and issues with insufficient information.",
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
  const issues = await getUnresolvedIssues();

  if (issues.length === 0) {
    console.log("No open issues; nothing to process");
  } else {
    let coordinatorProcessedCount = 0;
    let skippedIssueCount = 0;
    let safeCandidateCount = 0;

    for (const issue of issues) {
      const analystResult = await app.runJson(
        issueAnalyst.spec.id,
        `Return this real SonarQube issue as a structured candidate:\n${JSON.stringify(issue)}`,
        { signal: AbortSignal.timeout(timeoutMs) },
      );
      const candidate = analystResult.value;

      if (
        analystResult.run.agentId !== issueAnalyst.spec.id ||
        !analystResult.validation.passed
      ) {
        throw new Error("Sonar Issue Analyst returned an invalid candidate.");
      }

      const candidateMatchesIssue = candidateFields.every(
        (field) => Object.is(candidate[field], issue[field]),
      );
      if (!candidateMatchesIssue) {
        throw new Error("Sonar Issue Analyst changed fields in the candidate.");
      }

      const eligible =
        issue.type === "CODE_SMELL" &&
        (issue.severity === "MINOR" || issue.severity === "INFO");
      if (!eligible) {
        skippedIssueCount += 1;
        continue;
      }

      const coordinatorResult = await app.runJson(
        fixCoordinator.spec.id,
        `Review this candidate and decide whether it is safe to send for fixing. Do not make a fix. Candidate JSON:\n${JSON.stringify(candidate)}`,
        { signal: AbortSignal.timeout(timeoutMs) },
      );
      const decision = coordinatorResult.value;

      if (
        coordinatorResult.run.agentId !== fixCoordinator.spec.id ||
        !coordinatorResult.validation.passed ||
        typeof decision.sendForFix !== "boolean" ||
        typeof decision.reason !== "string" ||
        decision.reason.trim().length === 0
      ) {
        throw new Error("Fix Coordinator returned an invalid decision.");
      }

      coordinatorProcessedCount += 1;
      if (decision.sendForFix) {
        safeCandidateCount += 1;
      }
    }

    console.log(`Analyst reviewed ${issues.length} unresolved issues sequentially.`);
    console.log(`Fix Coordinator reviewed ${coordinatorProcessedCount} eligible issues.`);
    console.log(`Issues skipped by deterministic eligibility: ${skippedIssueCount}.`);
    console.log(`Candidates marked safe: ${safeCandidateCount}.`);
  }
} catch {
  console.error("SonarQube issue collaboration failed.");
  process.exitCode = 1;
}
