import { createProviderFromModel } from "@future-agi/omega-core";
import { agent, runAgent, tool } from "@future-agi/omega-sdk";

const expectedStatus = "Project status: healthy";
const timeoutMs = 120_000;
let toolCallCount = 0;

const provider = createProviderFromModel("ollama:qwen2.5:1.5b");

const getProjectStatus = tool({
  name: "get_project_status",
  description: "Return the current simple project status.",
  inputSchema: {},
  execute: () => {
    toolCallCount += 1;
    return expectedStatus;
  },
});

const statusAgent = agent({
  id: "project-status-checker",
  name: "Project Status Checker",
  instructions:
    "When asked for project status, call get_project_status. After it returns, report its result.",
  model: provider.id,
  tools: [getProjectStatus],
});

try {
  const result = await runAgent(
    statusAgent,
    "Call get_project_status now, then report its exact result.",
    {
      providers: [provider],
      run: { signal: AbortSignal.timeout(timeoutMs) },
    },
  );

  console.log("Qwen responded:", typeof result.content === "string" && result.content.length > 0);
  console.log("Agent tool calls recorded:", toolCallCount);

  const toolResult = result.toolResults.find(
    (entry) => entry.name === "get_project_status",
  );
  const toolSucceeded =
    toolCallCount > 0 &&
    toolResult?.ok === true &&
    toolResult.content === expectedStatus;

  console.log("Tool result:", toolResult?.content ?? "(not returned)");
  console.log("Expected tool result received:", toolSucceeded);

  if (!toolSucceeded) {
    throw new Error("The agent did not execute get_project_status successfully.");
  }
} catch (error) {
  console.error("Omega tool-call test failed:", error);
  process.exitCode = 1;
}
