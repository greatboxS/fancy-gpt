import pytest

from fancy_gpt.browser.direct_driver import DirectBrowserDriver, adapter_script, task_url
from fancy_gpt.bridge.client import BrowserTurnCancelled
from fancy_gpt.tunnels.manager import TunnelManager
from fancy_gpt.tunnels.registry import TunnelRegistry


class Page:
    def __init__(self, result=None):
        self.url = ""
        self.closed = False
        self.dispatches = []
        self.cancelled = False
        self.result = result or {"ok": True, "text": "Plain Markdown.", "responseIdentity": "bound"}
        self.script = None
        self.listeners = {}

    def on(self, name, listener):
        self.listeners[name] = listener

    def add_init_script(self, *, script):
        self.script = script

    def goto(self, url, **kwargs):
        self.url = url

    def evaluate(self, expr, arg=None):
        if ".run(" in expr:
            self.dispatches.append(arg)
        elif ".cancel(" in expr:
            self.cancelled = True
        elif ".poll(" in expr:
            return {"result": self.result, "progress": "Plain Markdown."}
        else:
            raise AssertionError(expr)

    def close(self):
        self.closed = True

    def is_closed(self):
        return self.closed


class Runtime:
    def __init__(self, result=None):
        self.pages = []
        self.started = False
        self.result = result

    def start(self):
        self.started = True

    def stop(self):
        self.started = False

    def new_page(self):
        p = Page(self.result)
        self.pages.append(p)
        return p


def test_cdp_registered_and_factory_multisite():
    spec = TunnelRegistry().get("chrome-cdp-local")
    assert spec.runtime.value == "cdp"
    assert not spec.capabilities.requires_extension
    driver = TunnelManager().driver_factory.build(spec)
    assert isinstance(driver, DirectBrowserDriver)


@pytest.mark.parametrize("site, expected", [
    ("chatgpt", "https://chatgpt.com/c/12345678"),
    ("gemini", "https://gemini.google.com/app/12345678"),
    ("glm", "https://chat.z.ai/c/12345678"),
    ("grok", "https://grok.com/c/12345678"),
    ("kimi", "https://www.kimi.com/chat/12345678"),
])
def test_site_routes_and_adapter(site, expected):
    assert task_url(site, "persistent", "12345678") == expected
    script = adapter_script(site)
    assert "FancyGPTDirectTransport" in script
    assert "window !== window.top" in script
    assert "__FANCYGPT_ADAPTER_BUILD__" not in script
    with pytest.raises(ValueError):
        task_url(site, "persistent", "https://evil.example/")
    with pytest.raises(ValueError):
        task_url("unknown", "persistent")


def test_turn_dispatch_once_response_binding_and_owned_tab_cleanup():
    rt = Runtime()
    d = DirectBrowserDriver(rt, endpoint="http://127.0.0.1:9222")
    d.start()
    turn = d.begin_turn(request_id="r", stage="focused", site="gemini")
    page = rt.pages[0]
    assert page.url == "https://gemini.google.com/app"
    d.submit(turn, "hello")
    with pytest.raises(RuntimeError):
        d.submit(turn, "duplicate")
    reply = d.wait_for_response(turn, timeout_s=5)
    assert reply.turn_id == turn.turn_id
    assert reply.text == "Plain Markdown."
    assert reply.response_identity == "bound"
    assert page.dispatches[0]["site"] == "gemini"
    assert page.dispatches[0]["prompt"] == "hello"
    assert len(page.dispatches) == 1
    with pytest.raises(RuntimeError):
        d.wait_for_response(turn, timeout_s=5)
    d.stop()
    assert page.closed and not rt.started


def test_cancellation_fenced_before_send():
    rt = Runtime()
    d = DirectBrowserDriver(rt, endpoint="local")
    d.start()
    turn = d.begin_turn(request_id="r", stage="focused", site="glm", generation_epoch=7)
    d.submit(turn, "hello")
    assert not d.cancel_turn(turn.turn_id, generation_epoch=6)
    assert d.cancel_turn(turn.turn_id, generation_epoch=7)
    with pytest.raises(BrowserTurnCancelled):
        d.wait_for_response(turn, timeout_s=5)
    assert not rt.pages[0].dispatches
    d.stop()


def test_empty_response_is_not_success():
    rt = Runtime({"ok": True, "text": ""})
    d = DirectBrowserDriver(rt, endpoint="local")
    d.start()
    turn = d.begin_turn(request_id="r", stage="focused")
    d.submit(turn, "hello")
    with pytest.raises(RuntimeError, match="no trustworthy response"):
        d.wait_for_response(turn, timeout_s=5)
    d.stop()


def test_redirect_prevents_prompt_submission():
    rt = Runtime()
    d = DirectBrowserDriver(rt, endpoint="local")
    d.start()
    turn = d.begin_turn(request_id="r", stage="focused", site="gemini")
    rt.pages[0].url = "https://accounts.google.com/"
    with pytest.raises(RuntimeError, match="authentication manually"):
        d.submit(turn, "hello")
    assert not rt.pages[0].dispatches
    d.stop()

@pytest.mark.parametrize("changed", [False, True])
def test_native_actions_validate_current_composer_and_click_once(changed):
    rt = Runtime()
    d = DirectBrowserDriver(rt, endpoint="local")
    d.start()
    turn = d.begin_turn(request_id="native", stage="focused", site="glm")
    page = rt.pages[0]
    actions = []
    snapshots = iter([
        {"clickPending": True, "actionKind": "fill", "selector": "textarea:visible"},
        {"clickPending": True, "actionKind": "click", "selector": "button:visible",
         "composerSelector": "textarea:visible"},
        {"result": {"ok": not changed, "text": "done", "error": "composer changed"}},
    ])
    original_evaluate = page.evaluate
    def evaluate(expr, arg=None):
        if ".poll(" in expr:
            return next(snapshots)
        if ".clickDone(" in expr:
            actions.append(("done", arg))
            return None
        return original_evaluate(expr, arg)

    class Locator:
        def __init__(self, selector):
            self.selector = selector

        def fill(self, text, **kwargs):
            actions.append(("fill", self.selector, text))

        def click(self, **kwargs):
            actions.append(("trial" if kwargs.get("trial") else "click", self.selector))

        def evaluate(self, expr, prompt, **kwargs):
            actions.append(("validate", self.selector, prompt))
            return not changed

    page.evaluate = evaluate
    page.locator = Locator
    d.submit(turn, "hello")
    try:
        if changed:
            with pytest.raises(RuntimeError, match="composer changed"):
                d.wait_for_response(turn, timeout_s=5)
        else:
            assert d.wait_for_response(turn, timeout_s=5).text == "done"
        assert actions[0] == ("fill", "textarea:visible", "hello")
        assert ("trial", "button:visible") in actions
        assert ("validate", "textarea:visible", "hello") in actions
        clicks = [a for a in actions if a[0] == "click"]
        assert clicks == ([] if changed else [("click", "button:visible")])
        if changed:
            assert any(a[0] == "done" and a[1] and "composer changed" in a[1] for a in actions)
    finally:
        d.stop()


def test_direct_provider_does_not_open_a_separate_health_tab():
    from fancy_gpt.providers.web_automation import ChatGPTWebAutomationProvider
    from fancy_gpt.models import ModelRequest

    rt = Runtime()
    d = DirectBrowserDriver(rt, endpoint="local")
    def unexpected_probe(*args, **kwargs):
        pytest.fail("normal direct request must not open a health probe tab")
    d.site_health = unexpected_probe
    p = ChatGPTWebAutomationProvider(d, timeout_s=5)
    p.start()
    try:
        result = p.execute(ModelRequest(request_id="one-tab", stage="focused",
            title="synthetic", prompt="hello", response_schema={}, metadata={"site":"chatgpt"}))
        assert result.raw_text == "Plain Markdown."
        assert len(rt.pages) == 1
        assert rt.pages[0].closed
    finally:
        p.stop()


def test_native_driver_fences_duplicate_click_after_uncertain_action():
    rt = Runtime()
    d = DirectBrowserDriver(rt, endpoint="local")
    d.start()
    turn = d.begin_turn(request_id="r", stage="focused", site="chatgpt")
    page = rt.pages[0]
    pending = {"clickPending": True, "actionKind": "click", "selector": "button:visible",
               "composerSelector": "#editor:visible"}
    snapshots = iter([pending, pending, {"result":{"ok":False,"error":"uncertain submit"}}])
    real_clicks, errors = [], []
    original_evaluate = page.evaluate
    def evaluate(expr, arg=None):
        if ".poll(" in expr:
            return next(snapshots)
        if ".clickDone(" in expr:
            errors.append(arg)
            return None
        return original_evaluate(expr, arg)
    class Locator:
        def click(self, **kwargs):
            if not kwargs.get("trial"):
                real_clicks.append(1)
                raise TimeoutError("uncertain native click")
        def evaluate(self, *args, **kwargs):
            return True
    page.evaluate = evaluate
    page.locator = lambda _: Locator()
    d.submit(turn, "hello")
    try:
        with pytest.raises(RuntimeError, match="uncertain submit"):
            d.wait_for_response(turn, timeout_s=5)
        assert len(real_clicks) == 1
        assert any("refusing a second native submit" in err for err in errors if err)
    finally:
        d.stop()


def test_observed_chatgpt_prompt_id_requires_exact_browser_post():
    import json
    from types import SimpleNamespace
    from fancy_gpt.browser.direct_driver import _observed_chatgpt_prompt_id

    prompt = "line 1\n  line 2"
    ident = "12345678-abcd-1234-1234-123456789abc"
    request = SimpleNamespace(
        url="https://chatgpt.com/backend-api/f/conversation", method="POST",
        post_data=json.dumps({"messages": [{"id": ident, "author": {"role": "user"},
                                             "content": {"parts": [prompt]}}]}),
    )
    assert _observed_chatgpt_prompt_id(request, prompt) == ident
    assert _observed_chatgpt_prompt_id(request, "line 1") is None
    assert _observed_chatgpt_prompt_id(request, prompt + "\n") == ident
    assert _observed_chatgpt_prompt_id(request, "line 1\n line 2") is None
    request.url = "https://example.com/backend-api/f/conversation"
    assert _observed_chatgpt_prompt_id(request, prompt) is None
    request.url = "https://chatgpt.com/backend-api/f/conversation"
    request.method = "GET"
    assert _observed_chatgpt_prompt_id(request, prompt) is None


@pytest.mark.parametrize("owned,changed,clicked,navigated,cleared", [
    (True, False, False, False, True),
    (True, True, False, False, False),
    (True, False, True, False, False),
    (True, False, False, True, False),
    (False, False, False, False, False),
])
def test_gemini_cleanup_only_owns_exact_unsent_draft(owned, changed, clicked, navigated, cleared):
    rt = Runtime()
    d = DirectBrowserDriver(rt, endpoint="local")
    d.start()
    turn = d.begin_turn(request_id="draft", stage="focused", site="gemini")
    lease = d._leases[turn.turn_id]
    page = lease.page
    if owned:
        lease.gemini_draft = ("editor", page.url, "synthetic prompt")
    lease.click_attempted = clicked
    if navigated:
        page.url += "/different"
    fills = []
    class Editor:
        def evaluate(self, expr, prompt, **kwargs):
            assert prompt == "synthetic prompt"
            return not changed
        def fill(self, value, **kwargs):
            fills.append(value)
    page.locator = lambda selector: Editor()
    page.wait_for_timeout = lambda ms: None
    d.close_turn(turn)
    assert fills == ([""] if cleared else [])
    assert page.closed
    d.stop()


@pytest.mark.parametrize("site", ["chatgpt", "gemini"])
@pytest.mark.parametrize("observer_alive", [True, False])
def test_native_response_uses_observer_liveness_not_absolute_deadline(monkeypatch, site, observer_alive):
    from types import SimpleNamespace
    import fancy_gpt.browser.direct_driver as module

    clock = [0.0]
    monkeypatch.setattr(module, "time", SimpleNamespace(
        monotonic=lambda: clock[0],
        sleep=lambda _seconds: clock.__setitem__(0, clock[0] + 1.0),
    ))
    rt = Runtime()
    d = DirectBrowserDriver(rt, endpoint="local")
    d.start()
    turn = d.begin_turn(request_id="event-driven", stage="focused", site=site)
    page = rt.pages[0]
    original = page.evaluate
    polls = [0]
    def evaluate(expr, arg=None):
        if ".poll(" not in expr:
            return original(expr, arg)
        polls[0] += 1
        result = ({"ok": True, "text": "final", "responseIdentity": "bound"}
                  if observer_alive and polls[0] >= 12 else None)
        return {"submitted": True, "phase": "response",
                "responseHeartbeat": polls[0] if observer_alive else 1,
                "result": result}
    page.evaluate = evaluate
    d.submit(turn, "hello")
    try:
        if observer_alive:
            assert d.wait_for_response(turn, timeout_s=2).text == "final"
            assert clock[0] > 5
        else:
            with pytest.raises(TimeoutError, match="response observer heartbeat lost"):
                d.wait_for_response(turn, timeout_s=2)
            assert not page.cancelled, "observer failure must not click Stop on accepted prompt"
        assert page.dispatches[0]["eventDrivenResponse"] is True
        assert page.dispatches[0]["responseIdleTimeoutMs"] == 2000
        assert len(page.dispatches) == 1
    finally:
        d.stop()


def test_managed_generation_has_no_elapsed_or_idle_deadline(monkeypatch):
    import fancy_gpt.browser.direct_driver as module
    clock = [100.0]
    monkeypatch.setattr(module.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(module.time, "sleep", lambda _: clock.__setitem__(0, clock[0] + 3600))
    rt = Runtime()
    d = DirectBrowserDriver(rt, endpoint="local")
    d.managed = True
    d.start()
    turn = d.begin_turn(request_id="long", stage="focused", site="chatgpt")
    page = rt.pages[0]
    snapshots = iter([
        {"submitted": True, "phase": "running", "responseHeartbeat": 1},
        {"submitted": True, "phase": "running", "responseHeartbeat": 1},
        {"submitted": True, "result": {"ok": True, "text": "finished after hours"}},
    ])
    original = page.evaluate
    page.evaluate = lambda expr, arg=None: next(snapshots) if ".poll(" in expr else original(expr, arg)
    d.submit(turn, "long task")
    assert d.wait_for_response(turn, timeout_s=5).text == "finished after hours"
    assert clock[0] >= 7300
    assert not page.cancelled
    assert page.dispatches[0]["unboundedResponse"] is True
    d.stop()


def test_managed_uncertain_click_preserves_tab():
    rt = Runtime()
    d = DirectBrowserDriver(rt, endpoint="local")
    d.managed = True
    d.start()
    turn = d.begin_turn(request_id="uncertain", stage="focused", site="chatgpt")
    d._leases[turn.turn_id].click_attempted = True
    d.stop()
    assert not rt.pages[0].closed
    assert not rt.pages[0].cancelled
