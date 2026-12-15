"""Managed one-turn entry point for persistent external job runners.

No new daemon or task scheduler: the caller owns durable process execution;
FancyGPT owns conversation resolution, browser lease and result capture.
"""
from __future__ import annotations

import hashlib
import json
import os
import time
from contextlib import contextmanager, nullcontext
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .browser.direct_driver import DirectBrowserDriver
from .engine import ReviewEngine
from .execution import ExecutionCoordinator
from .focused import FocusedAnswer, FocusedAnswerEngine, FocusedQuestion
from .models import ChatPolicy, RawRequest, RequestMode
from .project_models import ConversationStrategy
from .runtime_paths import user_data_dir
from .tunnels import TunnelManager

CONTRACT_VERSION = 1
MANAGED_TUNNEL = "chrome-cdp-local"
SITES = ("chatgpt", "gemini")


class ManagedTask(BaseModel):
    model_config = ConfigDict(extra="forbid")
    prompt: str = Field(min_length=3, max_length=700000)
    repo_root: str
    site: Literal["chatgpt", "gemini"] = "chatgpt"
    chat_policy: ChatPolicy = ChatPolicy.TEMPORARY
    session_id: str | None = None
    chat_id: str | None = None
    required_app: Literal["CustomCommander"] | None = None

    @model_validator(mode="after")
    def check_target(self):
        if self.chat_policy == ChatPolicy.TEMPORARY and (self.session_id or self.chat_id):
            raise ValueError("temporary cannot target saved session/chat")
        if self.chat_id and (not self.session_id or self.chat_policy != ChatPolicy.CONTINUE):
            raise ValueError("explicit chat requires session_id and continue")
        if self.required_app and self.site != "chatgpt":
            raise ValueError("CustomCommander requires ChatGPT")
        # Gemini's existing direct adapter has no provider-temporary route.
        if self.site == "gemini" and self.chat_policy == ChatPolicy.TEMPORARY:
            raise ValueError("Gemini does not support provider-temporary chat; use independent")
        return self


def _atomic(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump(data, stream, ensure_ascii=False)
        stream.flush()
        os.fsync(stream.fileno())
    tmp.replace(path)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _slot_count() -> int:
    # Capacity is an operator-configurable resource bound, not a team size.
    return max(1, int(os.getenv("FANCY_GPT_MANAGED_SLOTS", "5")))


@contextmanager
def browser_slot(root: Path, cancelled):
    """Cross-process permits for the existing local CDP route.

    Queue indefinitely; release via OS locks on process exit. Never impose a
    generation deadline. Linux implementation matches the deployed runtime.
    """
    import fcntl
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    while not cancelled():
        for i in range(_slot_count()):
            with (root / f"slot-{i}.lock").open("a+b") as handle:
                try:
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    continue
                try:
                    yield
                finally:
                    fcntl.flock(handle, fcntl.LOCK_UN)
                return
        time.sleep(.5)
    raise InterruptedError("cancelled before browser allocation")


class ManagedPromptEngine(FocusedAnswerEngine):
    """Use the existing one-pass coordinator without modifying a worker prompt."""
    def build_request(self, question, *, request_id=None):
        request = super().build_request(question, request_id=request_id)
        return request.model_copy(update={"prompt": question.question})

    @staticmethod
    def _answer_from_response(raw_text, request_id, question):
        if not raw_text or not raw_text.strip():
            raise ValueError("empty response")
        return FocusedAnswer(request_id=request_id, answer=raw_text)


class ManagedTunnelManager(TunnelManager):
    """Restrict v1 to the route with proven unbounded-generation support."""
    def __init__(self, *, app, callback, cancelled, shared):
        super().__init__(timeout_s=120.0)  # setup/acceptance budget only
        self.app, self.callback, self.cancelled, self.shared = app, callback, cancelled, shared

    def select(self, **kwargs):
        return super().select(tunnel_id=MANAGED_TUNNEL, require_automatic=True)

    def provider(self, selection):
        provider = super().provider(selection)
        driver = provider.driver
        if not isinstance(driver, DirectBrowserDriver):
            raise RuntimeError("selected route does not support managed generations")
        driver.managed = True
        driver.required_app = self.app
        driver.state_callback = self.callback
        driver.cancel_requested = self.cancelled
        driver.focus_lock = self.shared / "focus.lock"
        return provider


def health() -> dict:
    manager = TunnelManager()
    try:
        selection = manager.select(tunnel_id=MANAGED_TUNNEL)
        transport = selection.health.state.value
        detail = selection.health.detail
    except Exception as exc:
        transport, detail = "unavailable", str(exc)
    return {
        "contract_version": CONTRACT_VERSION, "route": MANAGED_TUNNEL,
        "transport": transport, "detail": detail,
        "authenticated": "not_probed", "plugin_verified": "per_submission",
        "generation_deadline": None, "managed_slots": _slot_count(),
        "sites": list(SITES), "chat_policies": [x.value for x in ChatPolicy],
        "plugin_sites": ["chatgpt"],
    }


def run(task: ManagedTask, *, workdir: Path, output: Path) -> dict:
    output.mkdir(parents=True, exist_ok=True, mode=0o700)
    # A managed output directory is single-use even when invoked outside Commander.
    fd = os.open(output / "run.claim", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    os.close(fd)
    state_file = output / "snapshot.json"
    cancel_file = output / "cancel"
    shared = user_data_dir() / "managed-cdp"
    state = {"contract_version": CONTRACT_VERSION, "state": "queued",
             "accepted": False, "click_attempted": False,
             "site": task.site, "chat_policy": task.chat_policy.value,
             "session_id": task.session_id, "chat_id": task.chat_id,
             "conversation_id": None, "partial_text": None}
    last = {}
    def publish(**delta):
        nonlocal last
        state.update(delta)
        if state != last:
            _atomic(state_file, {**state, "updated_at": _now()})
            last = dict(state)

    publish()
    engine = ReviewEngine(workdir)
    pending = None
    resolution = None
    cancelled = cancel_file.exists
    try:
        if cancelled():
            raise InterruptedError("cancelled before allocation")
        resolution = engine.conversations.resolve(RawRequest(
            mode=RequestMode.CONSULT, objective=task.prompt[:200],
            repo_root=task.repo_root, site=task.site,
            chat_policy=task.chat_policy, session_id=task.session_id, chat_id=task.chat_id,
        ))
        publish(session_id=resolution.session_id, chat_id=resolution.chat_id,
                conversation_id=resolution.conversation_id)
        lock = (engine.session_store.chat_operation_lock(resolution.session_id, resolution.chat_id)
                if resolution.session_id and resolution.chat_id else nullcontext())
        with lock:
            if cancelled():
                raise InterruptedError("cancelled before dispatch")
            if resolution.chat_id:
                chat = engine.session_store.get_chat(resolution.session_id, resolution.chat_id)
                if chat.archived_at:
                    raise ValueError("chat archived")
                resolution = resolution.model_copy(update={"conversation_id": chat.conversation_id})
                key = hashlib.sha256((resolution.session_id + ":" + resolution.chat_id).encode()).hexdigest()
                pending = workdir / "managed-pending" / (key + ".json")
                if pending.exists():
                    raise RuntimeError("UNRESOLVED_PREVIOUS_TURN: reconcile previous possible submission before continuing")
            def observation(event):
                # Fence before any send action, survive process/observer loss.
                if event["click_attempted"] and pending and not pending.exists():
                    _atomic(pending, {"output": str(output), "turn_id": event["turn_id"]})
                if (event["accepted"] and event["conversation_id"] and resolution.chat_id
                        and event["conversation_id"] != state.get("conversation_id")):
                    engine.conversations.bind_conversation(resolution, event["conversation_id"], MANAGED_TUNNEL)
                if not event["conversation_id"]:
                    event = {**event, "conversation_id": state.get("conversation_id")}
                publish(**event, state="running" if event["accepted"] else
                        "submitting" if event["click_attempted"] else "preparing")
            with browser_slot(shared, cancelled):
                if cancelled():
                    raise InterruptedError("cancelled before dispatch")
                publish(state="preparing")
                manager = ManagedTunnelManager(app=task.required_app, callback=observation,
                                               cancelled=cancelled, shared=shared)
                answer = ExecutionCoordinator(workdir, engine=engine, manager=manager,
                    focused_engine=ManagedPromptEngine()).run_focused(
                    FocusedQuestion(question=task.prompt, site=task.site,
                        conversation_strategy=(ConversationStrategy.RESUME if resolution.chat_id
                                               else ConversationStrategy.FRESH),
                        conversation_binding=resolution.conversation_id),
                    chat_resolution=resolution)
                if resolution.chat_id:
                    if not answer.conversation_binding:
                        raise RuntimeError("completed response lacks persistent conversation identity")
                    engine.conversations.bind_conversation(resolution, answer.conversation_binding, MANAGED_TUNNEL)
                publish(state="completed", accepted=True, answer=answer.answer,
                        request_id=answer.request_id, conversation_id=answer.conversation_binding,
                        partial_text=None)
                if pending:
                    pending.unlink(missing_ok=True)
    except Exception as exc:
        # A failed observer or ambiguous click is not permission to resend.
        uncertain = state["click_attempted"]
        publish(state="submission_uncertain" if uncertain else
                "cancelled" if cancelled() else "blocked",
                error=str(exc)[:1800])
    return state
