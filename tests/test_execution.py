from __future__ import annotations

import json
from pathlib import Path

import pytest

from fancy_gpt.browser import FakeBrowserDriver
from fancy_gpt.execution import ExecutionCoordinator, ExecutionFailed, ExecutionPhase
from fancy_gpt.models import RawRequest, RequestMode
from fancy_gpt.providers import ChatGPTWebAutomationProvider
from fancy_gpt.tunnels.models import TunnelHealth, TunnelHealthState, TunnelSelection


class _Manager:
    def __init__(self, provider=None, fail_select: bool = False):
        self._provider = provider
        self.fail_select = fail_select

    def select(self, **kwargs):
        if self.fail_select:
            raise RuntimeError("bridge unavailable")
        return TunnelSelection(
            tunnel_id="fake",
            reason="test",
            explicit=True,
            health=TunnelHealth(tunnel_id="fake", state=TunnelHealthState.HEALTHY, detail="ok"),
        )

    def provider(self, selection):
        return self._provider


def test_execution_store_preserves_each_raw_response_attempt(tmp_path: Path) -> None:
    from fancy_gpt.execution import ExecutionStore

    store = ExecutionStore(tmp_path)
    first = store.save_raw_response("exec-attempts", "malformed first response", attempt=0)
    second = store.save_raw_response("exec-attempts", "accepted second response", attempt=1)

    assert first.read_text(encoding="utf-8") == "malformed first response"
    assert second.read_text(encoding="utf-8") == "accepted second response"
    assert store.raw_response("exec-attempts") == "accepted second response"
    assert first != second


def test_execution_list_recent_excludes_diagnostic_sidecars(tmp_path: Path) -> None:
    from fancy_gpt.execution import ExecutionStatus, ExecutionStore

    store = ExecutionStore(tmp_path)
    status = ExecutionStatus(execution_id="exec-real", request_id="req-real",
        phase=ExecutionPhase.COMPLETE, created_at="now", updated_at="now")
    store.save(status)
    store.save_diagnostics(status.execution_id, {"streams": [], "settledBy": "page"})
    assert store.list_recent(limit=1) == [status]


def test_execution_records_failure_before_request_engine_runs(tmp_path: Path) -> None:
    coordinator = ExecutionCoordinator(tmp_path, manager=_Manager(fail_select=True))
    request = RawRequest(mode=RequestMode.REVIEW, objective="Review current code")
    with pytest.raises(ExecutionFailed) as exc_info:
        coordinator.run_review(request, skill_name="technical-review")
    status = exc_info.value.status
    assert status.phase == ExecutionPhase.FAILED
    assert status.error is not None
    assert status.error.layer == "tunnel"
    assert status.request_id
    assert coordinator.store.load(status.execution_id).error.code == "TUNNEL_SELECTION_FAILED"


def test_execution_tracks_full_review_phases(tmp_path: Path) -> None:
    planner = {
        "intent": ["review"], "domains": ["architecture"], "tags": [], "research_goal": "review",
        "research_questions": [{"id":"q1","question":"What matters?","rationale":"scope","priority":"P1"}],
        "local_context_requirements": [], "online_research": [], "source_map": [], "evidence_requirements": [],
        "tool_plan": [], "freshness": "version-specific", "missing_evidence": [],
        "report_contract": {"sections":["executive-summary","findings","recommendation","unknowns","validation-plan"],"require_citations":True,"require_evidence_mapping":True,"require_unknowns":True,"require_validation_plan":True,"style":"concise"},
        "research_budget": {"max_search_queries":10,"max_open_pages":10,"max_context_bytes":180000}
    }
    def final(turn):
        return json.dumps({
            "request_id": turn.request_id, "mode":"review", "status":"complete", "verdict":"ok",
            "executive_summary":"ok", "report_sections_completed":["executive-summary","findings","recommendation","unknowns","validation-plan"],
            "findings":[],"options":[],"hypotheses":[],"deliverables":[],"recommendation":"none","assumptions_challenged":[],"unknowns":[],
            "validation_plan":[{"step":"verify","expected_evidence":"result","pass_condition":"passes"}],"research_trace":[],"evidence_coverage":[],"sources":[],"confidence":0.9
        })
    provider = ChatGPTWebAutomationProvider(
        FakeBrowserDriver(['{"intent":', json.dumps(planner), '{"request_id":', final])
    )
    coordinator = ExecutionCoordinator(tmp_path, manager=_Manager(provider=provider))
    request = RawRequest(mode=RequestMode.REVIEW, objective="Review current code")
    report = coordinator.run_review(request, skill_name="technical-review")
    statuses = coordinator.store.list_recent()
    assert report.verdict == "ok"
    assert statuses[0].phase == ExecutionPhase.COMPLETE
    assert statuses[0].tunnel_id == "fake"
    assert statuses[0].request_id == report.request_id
    request_status = coordinator.engine.status(report.request_id)
    assert request_status.planner_response_file.endswith("planner-response-accepted.json")
    assert request_status.final_response_file.endswith("final-response-accepted.json")
    assert Path(request_status.planner_response_file).is_file()
    assert Path(request_status.final_response_file).is_file()
    assert (Path(request_status.planner_response_file).parent / "planner-response-reask-1.json").is_file()
    assert (Path(request_status.final_response_file).parent / "final-response-reask-1.json").is_file()


def test_execution_tracks_focused_answer(tmp_path: Path) -> None:
    from fancy_gpt.focused import FocusedQuestion

    def response(turn):
        return json.dumps({
            "request_id": turn.request_id,
            "answer": "Read only.",
            "material_context": ["The signal is an ADC input."],
            "unknowns": [],
            "next_action": None,
            "sources": [],
            "confidence": 0.95,
            "relevance_assessment": {
                "within_requested_scope": True,
                "necessary_expansions": [],
                "omitted_non_material_topics": ["ADC theory"],
            },
        })

    provider = ChatGPTWebAutomationProvider(FakeBrowserDriver([response]))
    coordinator = ExecutionCoordinator(tmp_path, manager=_Manager(provider=provider))
    answer = coordinator.run_focused(FocusedQuestion(question="Is this ADC signal read-only?"))
    status = coordinator.store.list_recent()[0]
    assert answer.answer == "Read only."
    assert status.kind == "focused"
    assert status.phase == ExecutionPhase.COMPLETE
    assert status.request_id == answer.request_id
    request = coordinator.engine.status(answer.request_id)
    assert request.state.value == "complete"
    assert request.route_name == "focused-answer"
    assert request.final_response_file


def test_execution_tracks_team_assignment(tmp_path: Path) -> None:
    from fancy_gpt.project_models import AgentRole
    from fancy_gpt.project_service import ProjectService

    service = ProjectService(tmp_path / "state")
    project = service.create_project(project_id="exec-team", name="Exec team", target="Research one fact")
    work = service.add_work_item(project.project_id, title="Research", objective="Resolve one fact", role=AgentRole.RESEARCHER)
    assignment = service.start_assignment(project.project_id, work.work_item_id)

    def response(turn):
        return json.dumps({
            "request_id": turn.request_id,
            "session_id": assignment.session.session_id,
            "work_item_id": assignment.work_item_id,
            "role": "researcher",
            "status": "complete",
            "summary": "Fact resolved.",
            "decisions": [], "evidence": [], "findings": [], "artifacts": [],
            "criterion_assessments": [], "next_actions": [], "confidence": 0.9,
            "relevance_assessment": {
                "within_requested_scope": True,
                "necessary_expansions": [],
                "omitted_non_material_topics": [],
            },
        })

    provider = ChatGPTWebAutomationProvider(FakeBrowserDriver(['{"request_id":', response]))
    coordinator = ExecutionCoordinator(tmp_path, manager=_Manager(provider=provider))
    outcome = coordinator.run_agent(assignment)
    status = coordinator.store.list_recent()[0]
    assert outcome.summary == "Fact resolved."
    first_attempt = coordinator.store.root / f"{status.execution_id}.response.attempt-0.txt"
    second_attempt = coordinator.store.root / f"{status.execution_id}.response.attempt-1.txt"
    assert first_attempt.read_text(encoding="utf-8") == '{"request_id":'
    assert '"summary": "Fact resolved."' in second_attempt.read_text(encoding="utf-8")
    assert coordinator.store.raw_response(status.execution_id) == second_attempt.read_text(encoding="utf-8")
    assert status.kind == "team"
    assert status.project_id == project.project_id
    assert status.session_id == assignment.session.session_id
    assert status.phase == ExecutionPhase.COMPLETE
    assert status.request_id == outcome.request_id
