import { getUnresolvedIssues } from "./sonar-client.mjs";
import { createNightCrewAgents, isEligibleIssue } from "./night-crew-agents.mjs";

const agents = createNightCrewAgents();

try {
  const issues = await getUnresolvedIssues();

  if (issues.length === 0) {
    console.log("No open issues; nothing to process");
  } else {
    let coordinatorProcessedCount = 0;
    let skippedIssueCount = 0;
    let safeCandidateCount = 0;

    for (const issue of issues) {
      const candidate = await agents.analyzeIssue(issue);
      if (!isEligibleIssue(issue)) {
        skippedIssueCount += 1;
        continue;
      }

      const decision = await agents.decideIssue(candidate);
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
