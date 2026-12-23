const SONAR_BASE_URL = "https://sonarcloud.io";
const PAGE_SIZE = 100;

export async function getUnresolvedIssues() {
  const token = process.env.SONAR_TOKEN?.trim();
  const projectKey = process.env.SONAR_PROJECT_KEY?.trim();

  if (!token) {
    throw new Error("SONAR_TOKEN is required.");
  }
  if (!projectKey) {
    throw new Error("SONAR_PROJECT_KEY is required.");
  }

  const issues = [];
  let expectedTotal;

  for (let page = 1; ; page += 1) {
    const url = new URL("/api/issues/search", SONAR_BASE_URL);
    url.searchParams.set("componentKeys", projectKey);
    url.searchParams.set("resolved", "false");
    url.searchParams.set("p", String(page));
    url.searchParams.set("ps", String(PAGE_SIZE));

    let response;
    try {
      response = await fetch(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new Error("Could not reach SonarQube Cloud within the request timeout.");
    }

    if (!response.ok) {
      throw new Error(`SonarQube Cloud returned HTTP ${response.status}.`);
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error("SonarQube Cloud returned invalid JSON.");
    }

    if (
      payload === null ||
      typeof payload !== "object" ||
      Array.isArray(payload) ||
      !Array.isArray(payload.issues) ||
      payload.paging === null ||
      typeof payload.paging !== "object" ||
      !Number.isInteger(payload.paging.total) ||
      payload.paging.total < 0
    ) {
      throw new Error("SonarQube Cloud returned an invalid issues response.");
    }

    if (expectedTotal === undefined) {
      expectedTotal = payload.paging.total;
    } else if (payload.paging.total !== expectedTotal) {
      throw new Error("SonarQube Cloud returned inconsistent pagination data.");
    }

    for (const issue of payload.issues) {
      if (
        issue === null ||
        typeof issue !== "object" ||
        ["key", "rule", "severity", "type", "message", "component"].some(
          (field) => typeof issue[field] !== "string",
        )
      ) {
        throw new Error("SonarQube Cloud returned an invalid issue.");
      }

      const line = issue.line ?? null;
      if (line !== null && (!Number.isInteger(line) || line < 1)) {
        throw new Error("SonarQube Cloud returned an invalid issue line.");
      }

      issues.push({
        key: issue.key,
        rule: issue.rule,
        severity: issue.severity,
        type: issue.type,
        message: issue.message,
        component: issue.component,
        line,
      });
    }

    if (issues.length >= expectedTotal) {
      if (issues.length !== expectedTotal) {
        throw new Error("SonarQube Cloud returned inconsistent pagination data.");
      }
      return issues;
    }

    if (payload.issues.length === 0) {
      throw new Error("SonarQube Cloud returned an incomplete issues response.");
    }
  }
}
