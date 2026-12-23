import { getUnresolvedIssues } from "./sonar-client.mjs";

try {
  const issues = await getUnresolvedIssues();
  console.log(`Unresolved SonarQube issues fetched: ${issues.length}`);
} catch (error) {
  console.error(`SonarQube issue smoke test failed: ${error.message}`);
  process.exitCode = 1;
}
