# Tech Debt Night Crew

An AI-assisted tech debt monitoring project built using Omega agents, SonarQube Cloud, Ollama and Tirion CLI.

## Architecture

- SonarQube Client: Fetches unresolved code-quality issues.
- Sonar Issue Analyst: Analyses and validates issues.
- Fix Coordinator: Evaluates issue eligibility and safety.
- Tirion Adapter: Provides a restricted dry-run fixing interface.
- Night Crew Runner: Performs sequential polling, checkpointing, logging and recovery.

## Prerequisites

- Node.js 22+
- npm
- Ollama with Qwen 2.5 1.5B
- SonarQube Cloud project and token

## Setup

Install dependencies:

    npm install

Configure SONAR_TOKEN and SONAR_PROJECT_KEY as environment variables.

## Run

Agent collaboration:

    npm run test:agent-collaboration

Runner tests:

    npm run test:night-crew-runner

Start the unattended runner:

    npm run start:night-crew

Default polling interval: 5 minutes.
Default run duration: 6 hours.

## Execution Evidence

The runner creates:

- runs/execution.jsonl
- runs/checkpoint.json
- runs/runner.lock

## Safety

Tirion live code execution remains disabled. The adapter currently operates in dry-run mode. Code changes require separate approval and verification.

## Links

GitHub: https://github.com/Pru84/tech-debt-night-crew

SonarQube: https://sonarcloud.io/project/overview?id=Pru84_tech-debt-night-crew

## License

MIT License. See LICENSE.