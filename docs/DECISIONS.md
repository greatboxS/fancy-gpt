# Architectural decisions

- Python 3.12+ for iteration speed and strong ecosystem support.
- Two product layers: Review Engine + thin MCP Server.
- Six canonical reasoning skills; no technology-specific skill proliferation.
- Four workflow profiles remain orchestration data, not Agent Skills.
- Thirteen technical domains hold source/evidence policy.
- Online two-pass planner/final reasoning.
- ChatGPT Web browser boundary is provider-neutral and mock-testable.
- No OpenAI API/Codex dependency in the core design.
- Filesystem and candidate-design isolation are code-level gates, not prompt-only guidance.
- Planner turns are always temporary implementation details; only final turns may enter durable chats.
- Session, chat, request, and model turn are separate lifecycle concepts.
- Session behavior is exposed through a repository port; MCP/CLI and filesystem persistence remain adapters.
- Persistent requests default to a repo-scoped session, while explicit sessions provide isolation and multiple chats.
- User-facing focused answers are text-first; strict structured output is reserved for machine-consumed control-plane stages.
- Browser turn completion is transport/identity evidence plus stable response text, never JSON parseability.
- Stream start/end signals are path-scoped to measured model reply endpoints; unrelated telemetry is not completion evidence.
- Structured control-plane responses get one bounded repair by default; parsing and semantic validation share the same repair boundary, while every raw attempt remains inspectable.
- A single absolute deadline covers composer discovery, prompt submission, and response capture; submission must not consume unbounded time before response timeout begins.
