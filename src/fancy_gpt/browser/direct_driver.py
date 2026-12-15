from __future__ import annotations

import json
import logging
import re
import threading
import time
import uuid
from dataclasses import dataclass, field
from importlib.resources import files
from typing import Any, Callable
from contextlib import nullcontext
from pathlib import Path
from fancy_gpt.file_lock import exclusive_file_lock
from urllib.parse import urlsplit

from fancy_gpt.browser.base import BrowserResponse, BrowserTurn
from fancy_gpt.bridge.client import BrowserTurnCancelled
from fancy_gpt.extension_utils import adapter_build_id
from fancy_gpt.stream_decoding import decode_stream
from fancy_gpt.web.runtime.browser_page import PageRuntime
from fancy_gpt.web.sites import SiteRegistry

# The same adapter/dispatcher/stream observer that the extension uses. Only
# the transport and tab ownership change. No credentials or private API calls.
_ASSETS = (
    "page_hook.js", "site_kit.js", "site_chatgpt.js", "site_gemini.js",
    "site_extra.js", "site_grok.js", "site_kimi.js", "site_glm.js", "content.js",
)
_ROUTES = {
    "chatgpt": ("https://chatgpt.com/?temporary-chat=true", "https://chatgpt.com/?temporary-chat=false", "https://chatgpt.com/c/"),
    "gemini": ("https://gemini.google.com/app", "https://gemini.google.com/app", "https://gemini.google.com/app/"),
    "grok": ("https://grok.com/", "https://grok.com/", "https://grok.com/c/"),
    "kimi": ("https://www.kimi.com/", "https://www.kimi.com/", "https://www.kimi.com/chat/"),
    "glm": ("https://chat.z.ai/", "https://chat.z.ai/", "https://chat.z.ai/c/"),
}
_LOG = logging.getLogger(__name__)
_ID = re.compile(r"[a-zA-Z0-9-]{8,64}\Z")

# No extension API is installed or emulated globally. This tiny transport
# implements only the dispatcher contract and has no access to host privileges.
# Python drives the tick (not a throttled page timer) and owns cancellation.
_SHIM = """
const state = {result: null, progress: null, handler: null, tick: null, jobId: null, click: null, submitted: false, phase: "composer-discovery", verifiedPromptId: null, responseHeartbeat: 0, waiters: []};
// Resolve through the adapter's own selector priority, never a second
// independent selector set or a stale element handle.
function uniqueLocator(element, selectors) {
  for (const selector of selectors ?? []) {
    const nodes = [...document.querySelectorAll(selector)].filter(globalThis.FancyGPTSiteKit.visible);
    if (nodes.length === 1 && nodes[0] === element) return selector + ":visible";
  }
  throw new Error("native action target has no unambiguous live locator");
}
function queueAction(action) {
  return new Promise((resolve, reject) => {
    if (state.click) { reject(new Error("native action already pending")); return; }
    state.click = {...action, resolve, reject};
  });
}
globalThis.FancyGPTDirectTransport = {
wait(ms) { return new Promise(resolve => state.waiters.push({at: Date.now() + ms, resolve})); },
onPhase(phase) { state.phase = phase; },
onResponsePoll() { state.responseHeartbeat += 1; },
verifiedPromptId() { return state.verifiedPromptId; },
submitControl(element, selectors, composer, composerSelectors) {
  return queueAction({kind:"click", selector:uniqueLocator(element, selectors),
    composerSelector:uniqueLocator(composer, composerSelectors)});
},
fillComposer(element, _prompt, selectors) {
  return queueAction({kind:"fill", selector:uniqueLocator(element, selectors)});
},
runtime: {
  onMessage: {addListener(fn) { state.handler = fn; }},
  sendMessage(message) {
    if (message.jobId === state.jobId && message.type === "fancy_progress") {
      state.progress = String(message.text ?? "");
    }
    if (message.jobId === state.jobId && message.type === "fancy_turn_submitted") state.submitted = true;
    return Promise.resolve();
  },
  connect() { return {
    onMessage: {addListener(fn) { state.tick = fn; }},
    disconnect() { state.tick = null; },
  }; },
}};
globalThis.FancyGPTDirect = {
  observePrompt(id) { state.verifiedPromptId = id; },
  run(message) {
    if (state.jobId !== null) throw new Error("direct page already owns a job");
    state.jobId = message.jobId;
    state.handler(message, {}, value => { state.result = value; });
  },
  poll() {
    const now = Date.now();
    const ready = state.waiters.filter(w => w.at <= now);
    state.waiters = state.waiters.filter(w => w.at > now);
    for (const waiter of ready) waiter.resolve();
    if (state.tick) state.tick();
    return {result: state.result, progress: state.progress, clickPending: !!state.click, actionKind: state.click?.kind ?? null, selector:state.click?.selector ?? null, composerSelector:state.click?.composerSelector ?? null, submitted: state.submitted, phase: state.phase, responseHeartbeat: state.responseHeartbeat};
  },
  clickDone(error) {
    if (!state.click) return;
    const pending = state.click;
    state.click = null;
    if (error) pending.reject(new Error(error)); else pending.resolve();
  },
  cancel() {
    if (state.click) this.clickDone("native submit cancelled");
    if (state.jobId && state.handler) {
      state.handler({type: "fancy_cancel_turn", jobId: state.jobId}, {}, () => {});
    }
  },
};
"""


def _observed_chatgpt_prompt_id(request: Any, prompt: str) -> str | None:
    """Read only an exact outgoing user message from a browser-generated POST.

    No API requests are made here. Never retain or log request bodies, cookies
    or headers. The matching ID survives UI truncation of a long user bubble.
    """
    url = urlsplit(request.url)
    if (request.method != "POST" or url.scheme != "https"
            or url.hostname != "chatgpt.com"
            or url.path not in {"/backend-api/conversation", "/backend-api/f/conversation"}):
        return None
    try:
        data = json.loads(request.post_data or "{}")
        msg = data["messages"][-1]
        ident = msg["id"]
        # ChatGPT's editor serialization removes the final newline of a
        # WorkTeam prompt (verified on the actual browser-generated POST).
        # Do not normalize internal whitespace or accept a partial prefix.
        parts = msg["content"]["parts"]
        exact = parts == [prompt] or (
            prompt.endswith("\n") and parts == [prompt[:-1]]
        )
        if (msg["author"]["role"] == "user" and exact
                and isinstance(ident, str) and _ID.fullmatch(ident)):
            return ident
    except (ValueError, KeyError, IndexError, TypeError, AttributeError):
        pass
    return None


def task_url(site: str, mode: str, conversation_id: str | None = None) -> str:
    if site not in _ROUTES:
        raise ValueError(f"unsupported direct browser site: {site}")
    if mode not in {"temporary", "persistent"}:
        raise ValueError(f"unsupported conversation mode: {mode}")
    fresh, persistent, continuation = _ROUTES[site]
    if conversation_id:
        if not _ID.fullmatch(conversation_id):
            raise ValueError("invalid conversation identity for direct browser")
        return continuation + conversation_id
    return persistent if mode == "persistent" else fresh


def adapter_script(site: str) -> str:
    import json

    hosts = SiteRegistry().get(site).hosts
    root = files("fancy_gpt").joinpath("extension_assets/chromium")
    sources = []
    for name in _ASSETS:
        source = root.joinpath(name).read_text(encoding="utf-8")
        if name == "site_kit.js":
            source = source.replace("__FANCYGPT_ADAPTER_BUILD__", adapter_build_id())
        sources.append(source)
    # Init only on the leased top-level site, never on OAuth/payment/other origins.
    return (
        "(() => { if (window !== window.top || location.protocol !== 'https:' || "
        f"!{json.dumps(list(hosts))}.includes(location.hostname)) return;\n"
        "if (globalThis.FancyGPTDirect) return;\n" + _SHIM + "\n"
        + "\n;\n".join(sources) + "\n})();"
    )


@dataclass
class _Lease:
    page: Any
    turn: BrowserTurn
    started_at: float
    submitted: bool = False
    prompt: str | None = None
    cancelled: threading.Event = field(default_factory=threading.Event)
    reason: str = "cancelled"
    progress: str | None = None
    accepted: bool = False
    terminal: bool = False
    phase: str = "composer-discovery"
    fill_attempts: int = 0
    click_attempted: bool = False
    click_completed: bool = False
    last_action_error: str | None = None
    observed_prompt_ids: set[str] = field(default_factory=set)
    # Only a draft we wrote into a verified empty Gemini editor is ours.
    # Keep it in memory for bounded pre-submit failure cleanup on this tab.
    gemini_draft: tuple[str, str, str] | None = None

    def submission_diagnostics(self) -> dict:
        return {
            "phase": self.phase,
            "fillAttempts": self.fill_attempts,
            "clickAttempted": self.click_attempted,
            "clickCompleted": self.click_completed,
            "submissionAccepted": self.accepted,
            "lastActionError": self.last_action_error,
            "verifiedPromptRequests": len(self.observed_prompt_ids),
        }


class DirectBrowserDriver:
    """Drive a pre-authenticated Chrome via the site-neutral page runtime.

    Each turn owns a new tab, not the user's open tabs. All Playwright calls
    remain on the caller thread; cancellation/progress cross threads only as
    in-memory state. Stopping detaches from Chrome, never closes the profile.
    """

    name = "direct-cdp-web"
    # The injected adapter on the actual turn tab owns composer readiness.
    # Explicit site_health remains available for standalone diagnostics.
    validates_site_on_turn = True

    def __init__(self, runtime: PageRuntime, *, endpoint: str, max_concurrent_turns: int = 5,
                 managed: bool = False, required_app: str | None = None,
                 state_callback: Callable[[dict], None] | None = None,
                 cancel_requested: Callable[[], bool] | None = None,
                 focus_lock: Path | None = None) -> None:
        self.runtime = runtime
        self.endpoint = endpoint
        self.max_concurrent_turns = max_concurrent_turns
        self.managed = managed
        self.required_app = required_app
        self.state_callback = state_callback
        self.cancel_requested = cancel_requested
        self.focus_lock = focus_lock
        if required_app and (not managed or required_app != "CustomCommander"):
            raise ValueError("unsupported managed app")
        self._leases: dict[str, _Lease] = {}
        self._started = False

    def start(self) -> None:
        if not self._started:
            self.runtime.start()
            self._started = True

    def stop(self) -> None:
        try:
            for lease in list(self._leases.values()):
                self.close_turn(lease.turn)
        finally:
            if self._started:
                self._started = False
                self.runtime.stop()

    def health_check(self) -> None:
        if not self._started:
            raise RuntimeError("direct browser runtime is not started")

    @staticmethod
    def _assert_site(page: Any, site: str) -> None:
        url = urlsplit(page.url)
        if url.scheme != "https" or not SiteRegistry().get(site).accepts_host(url.hostname or ""):
            raise RuntimeError(f"{site} redirected outside its site; complete authentication manually")

    def _open(self, site: str, url: str, *, timeout_ms: float = 30000) -> Any:
        self.health_check()
        page = self.runtime.new_page()
        try:
            page.add_init_script(script=adapter_script(site))
            page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
            self._assert_site(page, site)
            return page
        except BaseException:
            page.close()
            raise

    def site_health(self, site: str, *, timeout_s: float = 20.0) -> dict:
        deadline = time.monotonic() + timeout_s
        page = self._open(site, task_url(site, "persistent"), timeout_ms=min(30000, timeout_s * 1000))
        try:
            page.wait_for_function("() => !!globalThis.FancyGPTDirect", timeout=max(1, (deadline-time.monotonic())*1000))
            # ChatGPT/Gemini health checks are instantaneous; allow hydration
            # before concluding the composer is missing.
            while time.monotonic() < deadline:
                self._assert_site(page, site)
                payload = page.evaluate(
                    """async site => await globalThis.FancyGPTSites[site].healthCheck()""", site
                )
                if payload.get("ok"):
                    return payload
                time.sleep(0.3)
            raise RuntimeError(f"{site} composer unavailable; sign in manually in Chrome")
        finally:
            page.close()

    def begin_turn(self, *, request_id: str, stage: str, conversation_id: str | None = None,
                   conversation_mode: str = "temporary", site: str | None = None,
                   generation_epoch: int = 0) -> BrowserTurn:
        if len(self._leases) >= self.max_concurrent_turns:
            raise RuntimeError("direct browser capacity reached")
        site = site or "chatgpt"
        if self.managed and site not in {"chatgpt", "gemini"}:
            raise ValueError("managed unbounded response unsupported for site")
        if self.required_app and site != "chatgpt":
            raise ValueError("required app supported only on ChatGPT")
        started_at = time.monotonic()
        page = self._open(site, task_url(site, conversation_mode, conversation_id))
        turn = BrowserTurn(
            turn_id=f"direct-{uuid.uuid4().hex}", request_id=request_id, stage=stage,
            conversation_id=conversation_id, conversation_mode=conversation_mode,
            site=site, generation_epoch=generation_epoch,
        )
        self._leases[turn.turn_id] = _Lease(page, turn, started_at)
        return turn

    def submit(self, turn: BrowserTurn, prompt: str) -> None:
        lease = self._leases[turn.turn_id]
        if lease.submitted:
            raise RuntimeError("direct browser turn already submitted")
        if lease.cancelled.is_set():
            raise BrowserTurnCancelled(reason=lease.reason)
        self._assert_site(lease.page, turn.site or "chatgpt")
        # Store the prompt until the caller supplies its actual turn timeout.
        # A single dispatch below is the only possible submission.
        lease.prompt = prompt
        lease.submitted = True

    def _publish_managed_state(self, lease: _Lease) -> None:
        if not self.state_callback:
            return
        path = urlsplit(lease.page.url).path
        identity = path.rstrip("/").rsplit("/", 1)[-1]
        prefix = "/app/" if lease.turn.site == "gemini" else "/c/"
        conversation = identity if path.startswith(prefix) and _ID.fullmatch(identity) else None
        self.state_callback({
            "turn_id": lease.turn.turn_id,
            "conversation_id": conversation,
            "accepted": lease.accepted,
            "click_attempted": lease.click_attempted,
            "phase": lease.phase,
            "partial_text": lease.progress,
        })

    def _fill_managed_app(self, lease: _Lease, target: Any, prompt: str) -> None:
        # Only operate on this leased page. Verify the real mention chip and
        # entire prompt again immediately before the existing native send.
        page = lease.page
        page.bring_to_front()
        target.click(timeout=8000)
        page.keyboard.type("@CustomCommander")
        choice = page.get_by_role("button").filter(has=page.get_by_text("CustomCommander", exact=True)).filter(visible=True)
        choice.click(timeout=10000)
        editor = page.get_by_role("textbox", name="Ask ChatGPT")
        editor.wait_for(state="visible", timeout=10000)
        if editor.locator('[app-mention-name="customcommander"]').count() != 1:
            raise RuntimeError("PLUGIN_UNAVAILABLE: verified CustomCommander chip missing")
        editor.press("End")
        page.keyboard.insert_text(" " + prompt)

    def wait_for_response(self, turn: BrowserTurn, *, timeout_s: float) -> BrowserResponse:
        lease = self._leases[turn.turn_id]
        if not lease.submitted or lease.prompt is None:
            raise RuntimeError("direct browser turn not submitted or already dispatched")
        deadline = lease.started_at + timeout_s
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("direct browser turn deadline expired before submission")
        if lease.cancelled.is_set():
            raise BrowserTurnCancelled(reason=lease.reason)
        prompt = lease.prompt
        lease.prompt = None
        self._assert_site(lease.page, turn.site or "chatgpt")
        # The tab belongs to this one turn. Ignore requests before the actual
        # submit action and pass only the exact matching message ID to the DOM
        # adapter. No network interception, replay or request mutation.
        def observe_request(request: Any) -> None:
            if lease.click_attempted and not lease.cancelled.is_set():
                ident = _observed_chatgpt_prompt_id(request, prompt)
                if ident:
                    lease.observed_prompt_ids.add(ident)

        if (turn.site or "chatgpt") == "chatgpt":
            lease.page.on("request", observe_request)
        published_prompt_id = None
        event_driven = (turn.site or "chatgpt") in {"chatgpt", "gemini"}
        lease.page.evaluate("message => globalThis.FancyGPTDirect.run(message)", {
            "type": "fancy_execute_turn", "jobId": turn.turn_id, "site": turn.site,
            "prompt": prompt, "timeoutMs": max(1, int(remaining * 1000)),
            "continuing": bool(turn.conversation_id),
            "temporary": turn.conversation_mode == "temporary" and not turn.conversation_id,
            "generationEpoch": turn.generation_epoch,
            "eventDrivenResponse": event_driven,
            "responseIdleTimeoutMs": max(1000, int(timeout_s * 1000)),
            "unboundedResponse": self.managed,
            "requiredApp": self.required_app,
        })
        cancel_sent = False
        response_heartbeat = None
        # Once accepted, timeout_s is an inactivity/observer-liveness budget,
        # not a maximum duration of model generation. A live adapter can
        # observe a reasoning turn indefinitely; explicit cancellation still
        # has its own bounded cleanup deadline.
        # Allow a bounded cleanup grace period only for cancellation, not for
        # ordinary turns. A cancelled generation must never look successful.
        while time.monotonic() < deadline:
            self._assert_site(lease.page, turn.site or "chatgpt")
            if self.cancel_requested and self.cancel_requested():
                lease.cancelled.set()
            if lease.cancelled.is_set() and not cancel_sent:
                lease.page.evaluate("() => globalThis.FancyGPTDirect.cancel()")
                cancel_sent = True
                deadline = min(deadline, time.monotonic() + 5)
            if len(lease.observed_prompt_ids) > 1:
                raise RuntimeError("ambiguous browser-generated ChatGPT prompt identities")
            if lease.observed_prompt_ids:
                ident = next(iter(lease.observed_prompt_ids))
                if ident != published_prompt_id:
                    lease.page.evaluate("id => globalThis.FancyGPTDirect.observePrompt(id)", ident)
                    published_prompt_id = ident
            snapshot = lease.page.evaluate("() => globalThis.FancyGPTDirect.poll()")
            lease.progress = snapshot.get("progress")
            was_accepted = lease.accepted
            lease.accepted = lease.accepted or bool(snapshot.get("submitted"))
            heartbeat = snapshot.get("responseHeartbeat")
            if event_driven and lease.accepted and not cancel_sent:
                if self.managed:
                    # No model-duration or inactivity deadline. Only a proven
                    # terminal response or explicit cancellation ends a turn.
                    deadline = float("inf")
                elif not was_accepted or heartbeat != response_heartbeat:
                    deadline = time.monotonic() + max(5.0, timeout_s)
                response_heartbeat = heartbeat
            lease.phase = snapshot.get("phase") or lease.phase
            if self.managed:
                self._publish_managed_state(lease)
            if snapshot.get("clickPending") and not cancel_sent:
                # Locator actions re-resolve on rerender and wait for the
                # actual enabled/actionable control. Verify the composer again
                # immediately before the single side-effecting click.
                error = None
                action = snapshot.get("actionKind")
                try:
                    if lease.cancelled.is_set():
                        raise RuntimeError("cancelled before native action")
                    if time.monotonic() >= deadline:
                        raise TimeoutError("native action deadline expired")
                    cap_ms = 45000 if action == "fill" else 10000
                    action_timeout = max(1, min(cap_ms, (deadline-time.monotonic())*1000))
                    target = lease.page.locator(snapshot["selector"])
                    if action == "fill":
                        if lease.click_attempted:
                            raise RuntimeError("refusing to refill after submit was attempted")
                        lease.phase = "input"
                        if turn.site == "gemini":
                            # The editor may hydrate a saved draft between the
                            # adapter's discovery and native input. Recheck.
                            state = target.evaluate(
                                """(e,p) => globalThis.FancyGPTSites.gemini.composerHasPrompt(e,p)
                                    ? "matching" : ((e.value ?? e.textContent ?? "").trim() ? "occupied" : "empty")""",
                                prompt, timeout=action_timeout,
                            )
                            if state == "occupied":
                                raise RuntimeError("Gemini composer contains an unexpected draft before fill")
                            if state == "empty":
                                lease.gemini_draft = (snapshot["selector"], lease.page.url, prompt)
                            elif state != "matching":
                                raise RuntimeError("Gemini composer state unknown")
                        lease.fill_attempts += 1
                        with exclusive_file_lock(self.focus_lock) if self.focus_lock else nullcontext():
                            if self.required_app:
                                self._fill_managed_app(lease, target, prompt)
                            else:
                                target.fill(prompt, timeout=max(1, min(45000, (deadline-time.monotonic())*1000)))
                    elif action == "click":
                        if lease.click_attempted:
                            raise RuntimeError("refusing a second native submit")
                        lease.phase = "submit"
                        composer = lease.page.locator(snapshot["composerSelector"])
                        with exclusive_file_lock(self.focus_lock) if self.focus_lock else nullcontext():
                            target.click(trial=True, timeout=action_timeout)
                            self._assert_site(lease.page, turn.site or "chatgpt")
                            if turn.conversation_id and urlsplit(lease.page.url).path.rstrip("/") != urlsplit(task_url(turn.site or "chatgpt", turn.conversation_mode, turn.conversation_id)).path.rstrip("/"):
                                raise RuntimeError("conversation changed before native submit")
                            if lease.cancelled.is_set() or (self.cancel_requested and self.cancel_requested()):
                                raise RuntimeError("native submit cancelled before click")
                            verifier = (
                                "(element,prompt) => globalThis.FancyGPTSites.gemini.composerHasPrompt(element,prompt)"
                                if turn.site == "gemini" else
                                ("(element,prompt) => globalThis.FancyGPTSites.chatgpt.managedComposerHasPrompt(element,prompt,'CustomCommander')"
                                      if self.required_app else "(element,prompt) => globalThis.FancyGPTSiteKit.composerHasPrompt(element,prompt)")
                            )
                            if not composer.evaluate(
                                verifier,
                                prompt, timeout=max(1, min(3000, (deadline-time.monotonic())*1000)),
                            ):
                                raise RuntimeError("composer changed before native submit; refusing click")
                            if time.monotonic() >= deadline:
                                raise TimeoutError("native submit deadline expired")
                            # Fence before the side-effecting action, including when
                            # the browser reports a timeout after issuing the click.
                            lease.click_attempted = True
                            if self.managed:
                                self._publish_managed_state(lease)
                            target.click(timeout=max(1, min(8000, (deadline-time.monotonic())*1000)))
                            lease.click_completed = True
                    else:
                        raise RuntimeError("unknown direct input action")
                except Exception as exc:
                    error = f"native {action} failed: {str(exc).splitlines()[0][:180]}"
                    lease.last_action_error = error
                lease.page.evaluate("error => globalThis.FancyGPTDirect.clickDone(error)", error)
            result = snapshot.get("result")
            if result is not None:
                if result.get("cancelled") or lease.cancelled.is_set():
                    lease.terminal = bool(result.get("stoppedGeneration"))
                    raise BrowserTurnCancelled(
                        reason=lease.reason, partial_text=str(result.get("text") or ""),
                        stopped_generation=bool(result.get("stoppedGeneration")),
                        conversation_id=result.get("conversationId"),
                    )
                if not result.get("ok"):
                    raise RuntimeError(str(result.get("error") or "direct browser adapter failed") + f"; submission={lease.submission_diagnostics()}")
                text = str(result.get("text") or "")
                diagnostics = dict(result.get("diagnostics") or {})
                diagnostics["nativeSubmission"] = lease.submission_diagnostics()
                if not text or diagnostics.get("settledBy") == "stream":
                    decoded = decode_stream(turn.site or "chatgpt",
                        captures=diagnostics.get("streams"), bodies=diagnostics.get("streamBodies"))
                    if decoded is None or not decoded.trustworthy or not decoded.text:
                        raise RuntimeError("direct adapter returned no trustworthy response")
                lease.terminal = True
                return BrowserResponse(
                    turn_id=turn.turn_id, text=text,
                    response_identity=str(result.get("responseIdentity") or turn.turn_id),
                    conversation_id=result.get("conversationId"),
                    diagnostics=diagnostics,
                )
            time.sleep(0.2)
        if lease.cancelled.is_set():
            raise BrowserTurnCancelled(reason=lease.reason, partial_text=lease.progress or "")
        # A lost response observer is not a model completion or a request
        # rejection. Do not issue Stop after a confirmed native submission.
        # The caller still owns tab cleanup and explicit cancellation.
        if not (event_driven and lease.accepted) and not (self.managed and lease.click_attempted):
            try:
                lease.page.evaluate("() => globalThis.FancyGPTDirect.cancel()")
            except Exception:
                pass
        reason = ("response observer heartbeat lost" if event_driven and lease.accepted
                  else "direct browser turn deadline expired")
        raise TimeoutError(
            f"{reason} (submission accepted={lease.accepted}, "
            f"progress chars={len(lease.progress or '')}); submission={lease.submission_diagnostics()}"
        )

    def poll_progress(self, turn_id: str) -> str | None:
        lease = self._leases.get(turn_id)
        return lease.progress if lease else None

    def cancel_turn(self, turn_id: str, *, generation_epoch: int = 0, reason: str = "cancelled") -> bool:
        lease = self._leases.get(turn_id)
        if lease is None or lease.turn.generation_epoch != generation_epoch:
            return False
        lease.reason = reason
        lease.cancelled.set()
        return True

    @staticmethod
    def _discard_unsent_gemini_draft(lease: _Lease) -> None:
        # Never clean a draft after any possible submit; a timeout can follow
        # a real click. Never touch a different tab, route or unknown text.
        if (lease.gemini_draft is None or lease.click_attempted
                or lease.accepted):
            return
        selector, url, prompt = lease.gemini_draft
        if lease.page.url != url:
            return
        try:
            editor = lease.page.locator(selector)
            if editor.evaluate(
                "(e,p) => globalThis.FancyGPTSites.gemini.composerHasPrompt(e,p)",
                prompt, timeout=1500,
            ):
                editor.fill("", timeout=2000)
                # Allow Quill's draft update to propagate before closing.
                lease.page.wait_for_timeout(600)
        except Exception:
            # Cleanup is best effort and must not obscure the original error.
            _LOG.warning("Could not discard owned unsent Gemini draft")

    def close_turn(self, turn: BrowserTurn) -> None:
        lease = self._leases.pop(turn.turn_id, None)
        if lease is not None and not lease.page.is_closed():
            if self.managed and lease.click_attempted and not lease.terminal:
                # A lost observer is not permission to stop or close a turn
                # that may still be working. Leave the owned tab for recovery.
                return
            try:
                self._discard_unsent_gemini_draft(lease)
            finally:
                lease.page.close()
