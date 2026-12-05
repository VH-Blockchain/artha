// Conventional Commits with this repo's types and scopes (CONTRIBUTING.md §2).
const TASK_ID = /^P\d(\.\d+)?\b/; // e.g. "P3.4 bounded DFS …" or phase-level "P0 …"

export default {
  extends: ["@commitlint/config-conventional"],
  plugins: [
    {
      rules: {
        "subject-task-id": ({ subject }) => [
          !subject || TASK_ID.test(subject),
          "subject should start with a BUILD_PLAN task id, e.g. 'P3.4 add cycle search' (CONTRIBUTING.md §2)",
        ],
      },
    },
  ],
  rules: {
    "type-enum": [
      2,
      "always",
      ["feat", "fix", "refactor", "test", "docs", "chore", "ci", "perf", "build", "security", "style", "revert"],
    ],
    "scope-enum": [
      2,
      "always",
      [
        "web",
        "api",
        "worker",
        "shared",
        "config",
        "chain",
        "dex",
        "amm-math",
        "engine",
        "execution",
        "e2e",
        "db",
        "contracts",
        "infra",
        "docs",
        "adr",
        "ci",
        "tools",
        "deps",
      ],
    ],
    "subject-case": [0],
    "header-max-length": [2, "always", 100],
    "body-max-line-length": [1, "always", 100],
    "subject-task-id": [1, "always"], // warning: small chores may not map to a task
  },
};
