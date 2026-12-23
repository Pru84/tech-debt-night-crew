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

const app = createOmega({ agents: [fixCoordinator], providers: [provider] });

try {
  const result = await app.runJson(
    fixCoordinator.spec.id,
    `Review this candidate issue JSON and decide whether it is safe to send for fixing:\n${JSON.stringify(candidateIssue)}`,
    { signal: AbortSignal.timeout(timeoutMs) },
  );

  const decision = result.value;
  const invokedSuccessfully =
    result.run.agentId === fixCoordinator.spec.id &&
    typeof decision.sendForFix === "boolean" &&
    typeof decision.reason === "string" &&
    decision.reason.trim().length > 0;

  console.log("Fix Coordinator responded:", result.run.content.length > 0);
  console.log("Coordinator agent id:", result.run.agentId);
  console.log("Decision:", JSON.stringify(decision));
  console.log("Structured response validated:", result.validation.passed);
  console.log("Coordinator invocation successful:", invokedSuccessfully);

  if (!invokedSuccessfully || !result.validation.passed) {
    throw new Error("Fix Coordinator did not return a valid structured decision.");
  }
} catch (error) {
  console.error("Fix Coordinator smoke test failed:", error);
  process.exitCode = 1;
}
