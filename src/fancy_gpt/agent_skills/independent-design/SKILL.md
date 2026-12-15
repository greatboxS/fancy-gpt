---
name: independent-design
description: Derive a complete design from requirements and constraints without candidate-solution anchoring.
compatibility: fancy-gpt MCP/CLI
---

# independent-design

Use this skill when the requested reasoning mode is **design**. Technical specialization belongs in the request `domains` and `focus`; do not create a new skill for a narrow technology.

## Required inputs

- Objective and constraints.
- Relevant domain(s) and focused technical questions.
- Local artifacts only when they are needed; mark a design candidate as `role: candidate-solution`.
- Desired freshness/risk level when version-sensitive or production-critical.

## Choose the response contract first

For consultation, research, diagnosis or review whose answer is consumed by
a human or another agent, default to MCP `ask_focused` (CLI `fancy-gpt ask`).
Use `response_intent: deep` for complex questions. Supply the relevant context
in the question and read the returned `answer` directly as Markdown/text;
do not demand a JSON envelope or reparse the answer. Use the structured
workflow below only when a machine-validated report, planner-driven local
evidence collection, or an explicit structured contract is required.

## Structured workflow

1. Route the request through fancy-gpt using this canonical skill.
2. Let the online pre-request planner identify research questions, source priorities, local context requirements, and evidence requirements.
3. Let the ContextBuilder collect only the filtered local evidence.
4. Run the final online model with the ResearchManifest + ContextPack.
5. Reject outputs that do not satisfy the structured mode contract and evidence gates.

## Output contract

Required report sections: executive-summary, design, alternatives, risks, validation-plan.

Quality gates:
- Candidate-solution artifacts are excluded by data flow.
- A complete reusable design deliverable is required.

When the structured contract is required, do not bypass its planner/context/evidence gates.
