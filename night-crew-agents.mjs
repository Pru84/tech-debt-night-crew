import { createProviderFromModel } from "@future-agi/omega-core";
import { agent, createOmega } from "@future-agi/omega-sdk";

export const candidateFields = Object.freeze([
  "key",
  "rule",
  "severity",
  "type",
  "message",
  "component",
  "line",
]);

export function isEligibleIssue(issue) {
  return (
    issue?.type === "CODE_SMELL" &&
    (issue.severity === "MINOR" || issue.severity === "INFO")
  );
}

function signalWithTimeout(signal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

export function createNightCrewAgents({ timeoutMs = 120_000 } = {}) {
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
      line: { anyOf: [{ type: "integer" }, { type: "null" }] },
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

  return {
    async analyzeIssue(issue, signal) {
      const result = await app.runJson(
        issueAnalyst.spec.id,
        `Return this real SonarQube issue as a structured candidate:\n${JSON.stringify(issue)}`,
        { signal: signalWithTimeout(signal, timeoutMs) },
      );
      const candidate = result.value;

      if (
        result.run.agentId !== issueAnalyst.spec.id ||
        !result.validation.passed ||
        candidate === null ||
        typeof candidate !== "object" ||
        !candidateFields.every((field) => Object.is(candidate[field], issue[field]))
      ) {
        throw new Error("Sonar Issue Analyst returned an invalid candidate.");
      }
      return candidate;
    },

    async decideIssue(candidate, signal) {
      if (!isEligibleIssue(candidate)) {
        throw new Error("Fix Coordinator received an ineligible issue.");
      }

      const result = await app.runJson(
        fixCoordinator.spec.id,
        `Review this candidate and decide whether it is safe to send for fixing. Do not make a fix. Candidate JSON:\n${JSON.stringify(candidate)}`,
        { signal: signalWithTimeout(signal, timeoutMs) },
      );
      const decision = result.value;

      if (
        result.run.agentId !== fixCoordinator.spec.id ||
        !result.validation.passed ||
        typeof decision.sendForFix !== "boolean" ||
        typeof decision.reason !== "string" ||
        decision.reason.trim().length === 0
      ) {
        throw new Error("Fix Coordinator returned an invalid decision.");
      }
      return decision;
    },
  };
}
