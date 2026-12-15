/* ChatGPT site adapter. Owns every ChatGPT DOM assumption. */
(() => {
  // Everything that is not a ChatGPT DOM assumption comes from the shared kit,
  // so a second adapter starts from what already works rather than repeating it.
  const kit = globalThis.FancyGPTSiteKit;
  const {firstVisible, firstEnabled, composerHasPrompt, waitFor, findButtonByText, setComposer, looksLikeCompleteJson, stopGeneration,
         observeText, createCompletionGate, createActivityWaiter, watchVisibility} = kit;

  const SELECTORS = {
    // The pending-home-input textarea is a hydration placeholder. It is
    // not the model composer and will be removed when the app starts.
    nativeComposer: ["#prompt-textarea", 'main [contenteditable="true"][role="textbox"]'],
    composer: ["#prompt-textarea", 'main [contenteditable="true"][role="textbox"]', "textarea", '[contenteditable="true"]'],
    send: ['button[data-testid="send-button"]', 'button[aria-label*="Send"]'],
    stop: ['button[data-testid="stop-button"]', 'button[aria-label*="Stop"]'],
    // Other ways the page says it is still working. The stop control alone is
    // not enough: both independent reviews pointed out it disappears between a
    // tool or reasoning phase and the text that follows, and a turn judged
    // finished there is judged finished half way through. Selectors that do not
    // match simply contribute nothing, so listing several is cheap insurance.
    generating: [
      '[data-is-streaming="true"]',
      ".result-streaming",
      '[aria-busy="true"]',
      '[data-testid="thinking-indicator"]',
    ],
    turns: "[data-turn-id]",
    assistant: ['[data-message-author-role="assistant"]', '[data-testid="conversation-turn-assistant"]'],
    // The turn container also owns Copy/feedback controls. Reading its
    // innerText contaminates the protocol envelope with UI labels.
    // Measured live: [data-message-content] matched zero nodes on every turn,
    // while .markdown held exactly the reply and none of the "ChatGPT said:"
    // screen-reader label that sits beside it in the turn.
    assistantContent: ['.markdown']
  };

  function composerRoot(composer) {
    return composer?.closest("form") ?? composer?.parentElement ?? document;
  }

  /* Is the page still working on this turn?
   *
   * Any one of these is positive evidence of activity. Their absence is not
   * evidence of completion, which is why the completion gate also requires the
   * text to stop changing.
   */
  function isGenerating() {
    return Boolean(firstVisible(SELECTORS.stop) || firstVisible(SELECTORS.generating));
  }

  function sendControl(composer) {
    return firstEnabled(SELECTORS.send, composerRoot(composer)) ?? firstEnabled(SELECTORS.send);
  }

  function describeControls(composer) {
    const counts = {};
    for (const selector of [...SELECTORS.send, ...SELECTORS.composer]) {
      counts[selector] = document.querySelectorAll(selector).length;
    }
    const text = composer ? (composer.value ?? composer.textContent ?? "") : "";
    return JSON.stringify({
      url: location.pathname,
      composerFound: Boolean(composer),
      composerChars: text.length,
      matches: counts,
    });
  }

  function turnElements() {
    const legacy = [...document.querySelectorAll(SELECTORS.turns)];
    // Current ChatGPT DIL rendering exposes a stable message id on the
    // response root instead of the legacy turn attributes.
    const dil = [...document.querySelectorAll("[data-dil-response][data-dil-message-id]")]
      .filter(node => !legacy.some(parent => parent.contains?.(node)));
    const nodes = [...legacy, ...dil];
    if (legacy.length && dil.length) nodes.sort((a, b) =>
      a.compareDocumentPosition?.(b) & 4 ? -1 : 1);
    return nodes;
  }

  function turnId(el) {
    return el.getAttribute("data-turn-id") ||
      (el.getAttribute("data-dil-message-id") ? "dil:" + el.getAttribute("data-dil-message-id") : null);
  }

  function turnIds() {
    return turnElements().map(turnId).filter(Boolean);
  }

  function turnRole(turn) {
    if (turn?.getAttribute?.("data-dil-message-id") && turn.matches?.("[data-dil-response]")) return "assistant";
    const direct = turn?.getAttribute?.("data-message-author-role");
    if (direct) return direct;
    if (turn?.querySelector?.('[data-message-author-role="user"]')) return "user";
    if (turn?.querySelector?.('[data-message-author-role="assistant"]')) return "assistant";
    return null;
  }

  // A required app is a visible composer chip, not merely a name in the prompt.
  // Only the managed path opts into this verifier; ordinary turns retain exact
  // native composer matching.
  function managedComposerHasPrompt(element, prompt, app) {
    if (!app) return composerHasPrompt(element, prompt);
    if (app !== "CustomCommander" || !element) return false;
    const chips = element.querySelectorAll('[app-mention-name="customcommander"]');
    if (chips.length !== 1) return false;
    const normalize = s => String(s ?? "").replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ");
    const expected = normalize(prompt);
    if (!expected) return false;
    // innerText is presentation text: ChatGPT may render spacing around URLs
    // that is absent from the actual rich-text node content. Never weaken
    // byte-sensitive prompt matching by collapsing all whitespace.
    const blocks = [...(element.childNodes ?? [])];
    if (blocks.length && blocks.every(node => /^(P|DIV)$/i.test(node.tagName ?? ""))) {
      const read = node => {
        if (node.nodeType === 3) return node.nodeValue ?? "";
        if (node.nodeType !== 1 && !node.tagName) return "";
        if (node.getAttribute?.("app-mention-name") != null) return "";
        if (node.tagName === "BR") return "";
        return [...(node.childNodes ?? [])].map(read).join("");
      };
      const payload = normalize(blocks.map(read).join("\n"));
      // Native mention insertion contributes one editor spacer and the
      // keyboard input contributes another. Both belong to the app chip,
      // before the requested prompt; no internal whitespace is normalized.
      return [1, 2].some(count => {
        const body = payload.slice(count);
        return payload.startsWith(" ".repeat(count)) &&
          (body === expected || (expected.endsWith("\n") && body === expected.slice(0, -1)));
      });
    }
    // Minimal fallback for one-node editor. No fuzzy whitespace comparison.
    return normalize(element.innerText) === "CustomCommander " + expected;
  }
  function promptTextMatches(text, prompt, app) {
    const normalize = value => String(value ?? "").replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ").trim();
    if (normalize(text) === normalize(prompt)) return true;
    if (app !== "CustomCommander") return false;
    const norm = s => String(s ?? "").replace(/\s+/g, " ").trim();
    return norm(text) === "CustomCommander " + norm(prompt);
  }
  function newestSubmittedUserTurnId(baseline, prompt = null, app = null) {
    const turns = turnElements();
    const lastKnown = prompt == null ? -1 : turns.findLastIndex(t => baseline.has(turnId(t)));
    if (prompt != null && baseline.size && lastKnown < 0) return null;
    const freshUsers = turns.slice(lastKnown + 1).filter(turn => {
      const id = turnId(turn);
      if (!id || baseline.has(id) || turnRole(turn) !== "user") return false;
      if (prompt == null) return true;
      const content = turn.matches?.('[data-message-author-role="user"]')
        ? turn : turn.querySelector('[data-message-author-role="user"]');
      return promptTextMatches(content?.textContent, prompt, app)
        || promptTextMatches(content?.innerText, prompt, app);
    });
    return freshUsers.length ? turnId(freshUsers[freshUsers.length - 1]) : null;
  }

  function assistantText(identity) {
    const turns = turnElements().filter(el => turnId(el) === identity);
    if (turns.length !== 1) return null;
    const turn = turns[0];
    const {readLiveText} = globalThis.FancyGPTSiteKit;
    if (turn.getAttribute("data-dil-message-id") && turn.matches?.("[data-dil-response]")) {
      return readLiveText(turn) || null;
    }
    const role = turn.getAttribute("data-message-author-role");
    if (role === "assistant") {
      for (const selector of SELECTORS.assistantContent) {
        // Every matching part, not just the first: ChatGPT splits one assistant
        // turn into several content parts, and reading one of them truncates
        // the reply into something that can never parse as a complete envelope.
        const parts = [...turn.querySelectorAll(selector)]
          // A nested match is already covered by the ancestor that contains it.
          .filter((node, _, all) => !all.some(other => other !== node && other.contains?.(node)))
          .map(node => readLiveText(node))
          .filter(Boolean);
        if (parts.length) return parts.join("\n").trim() || null;
      }
      return readLiveText(turn) || null;
    }
    for (const selector of SELECTORS.assistant) {
      if (turn.matches?.(selector)) return readLiveText(turn) || null;
      const child = turn.querySelector(selector);
      if (child) return readLiveText(child) || null;
    }
    return null;
  }

  // A DIL turn owns both the accepted user prompt and its assistant
  // response. A response root alone is not evidence of a newly sent turn:
  // hydration can materialize arbitrarily many historical responses.
  function acceptedPrompts() {
    return [...document.querySelectorAll("[data-accepted-prompt-id]")]
      .map(node => ({
        id: node.getAttribute("data-accepted-prompt-id"),
        node,
        container: node.closest("[data-content-search-turn-key]"),
        text: node.querySelector("[data-user-message-bubble]")?.querySelector("[data-search-result-target]"),
      })).filter(x => x.id && x.container);
  }

  function acceptedPromptAnchor(previousIds, prompt, verifiedId = null, app = null) {
    const turns = acceptedPrompts();
    const lastKnown = turns.findLastIndex(x => previousIds.has(x.id));
    if (previousIds.size && lastKnown < 0) return null;
    const candidates = turns.slice(lastKnown + 1).filter(x => !previousIds.has(x.id)
      && (verifiedId ? x.id === verifiedId : x.text && (promptTextMatches(x.text.textContent, prompt, app) || promptTextMatches(x.text.innerText, prompt, app))));
    if (candidates.length > 1) throw new Error("ambiguous ChatGPT accepted prompt");
    return candidates[0] ?? null;
  }

  // A response toolbar is a positive site state, unlike a quiet text
  // prefix or a temporarily absent Stop button. DIL has separate prompt and
  // assistant toolbars in the same accepted-turn container. The assistant
  // toolbar contains enabled toggle and menu actions; the prompt one does not.
  function responseTerminalEvidence(turn, anchor) {
    if (!turn) return null;
    const root = anchor?.container ?? turn;
    if (!root.contains(turn)) return null;
    const ready = button => kit.visible(button) && !button.disabled &&
      button.getAttribute("aria-disabled") !== "true";
    for (const group of root.querySelectorAll("[data-markdown-copy]")) {
      if (group.contains(turn) || turn.contains(group) || group.closest("[data-user-message-bubble]")) continue;
      const buttons = [...group.querySelectorAll("button")].filter(ready);
      if (buttons.some(b => b.getAttribute("aria-pressed") != null) &&
          buttons.some(b => b.getAttribute("aria-haspopup") != null)) {
        return "bound-assistant-actions";
      }
    }
    // Legacy markup exposes the assistant turn's own action test IDs.
    if (!anchor && firstVisible(['button[data-testid="copy-turn-action-button"]'], turn) &&
        firstVisible(['button[data-testid="good-response-turn-action-button"]',
          'button[data-testid="bad-response-turn-action-button"]'], turn)) {
      return "bound-legacy-actions";
    }
    return null;
  }

  function currentConversationId() {
    const match = location.pathname.match(/^\/c\/([a-zA-Z0-9-]+)/);
    return match ? match[1] : null;
  }

  async function healthCheck() {
    if (location.hostname !== "chatgpt.com") return {ok: false, reason: "unexpected-host", build: kit.build};
    const composer = firstVisible(globalThis.FancyGPTDirectTransport ? SELECTORS.nativeComposer : SELECTORS.composer);
    return {
      ok: Boolean(composer),
      reason: composer ? "ready" : "composer-unavailable",
      build: kit.build,
    };
  }

  async function executeTurn(prompt, timeoutMs, onProgress, options = {}) {
    if (location.hostname !== "chatgpt.com") throw new Error("FancyGPT ChatGPT adapter loaded on unexpected host");
    const deadline = kit.createDeadline(timeoutMs, "ChatGPT");
    const waitWithinDeadline = deadline.wait;
    const nativeSubmit = typeof options?.submitControl === "function";
    const composerSelectors = nativeSubmit ? SELECTORS.nativeComposer : SELECTORS.composer;
    const getComposer = () => firstVisible(composerSelectors);
    const composer = await waitWithinDeadline(getComposer, 20000, "ChatGPT composer unavailable; sign in first");
    if (nativeSubmit && options.continuing) {
      options.onPhase?.("history");
      await kit.settleHistory(() => [...acceptedPrompts().map(x => x.id), ...turnIds()], deadline, "ChatGPT");
    }
    /* Remember what each turn said, not merely that it existed.
     *
     * A fast reply is not always a new turn: the page can answer by updating a
     * turn that was already on screen. Treating "already in the baseline" as
     * "not mine" then skips the reply forever and the turn stalls with the
     * answer visible - a false timeout on exactly the quickest replies.
     */
    // Resuming an existing conversation lands on a page that is still hydrating:
    // the composer is already visible, but the app has not attached to it yet, so
    // a single write is silently dropped and the send button never appears. Keep
    // re-writing until the app acknowledges by revealing the send control.
    let send = null;
    let target = composer;
    if (nativeSubmit) {
      const ready = await kit.prepareNativeComposer(prompt, deadline, getComposer, sendControl, composerSelectors, options, "ChatGPT", (element, expected) => managedComposerHasPrompt(element, expected, options.requiredApp));
      target = ready.composer;
      send = ready.send;
    }
    for (let attempt = 0; !nativeSubmit && attempt < 6 && !send && deadline.remainingMs() > 0; ++attempt) {
      target = firstVisible(SELECTORS.composer) || composer;
      try {
        if (typeof options?.fillComposer === "function") await options.fillComposer(target, prompt, SELECTORS.composer);
        else setComposer(target, prompt);

        send = await waitWithinDeadline(() => {
          const current = firstVisible(SELECTORS.composer);
          if (options.fillComposer && !composerHasPrompt(current, prompt)) return null;
          target = current || target;
          return sendControl(target);
        }, 2500, "send control not ready yet");
      } catch (_) {
        if (deadline.remainingMs() > 0) {
          await new Promise(resolve => setTimeout(resolve, Math.min(600, deadline.remainingMs())));
        }
      }
    }
    if (!send) {
      const reason = deadline.remainingMs() <= 0
        ? "ChatGPT send control unavailable before the turn deadline expired: "
        : "ChatGPT send control unavailable: ";
      throw new Error(reason + describeControls(target));
    }

    /* Capture history only after the resumed composer is submit-ready.
     *
     * The composer becomes visible before a continued conversation finishes
     * hydrating. If the baseline is taken at first composer visibility, older
     * assistant turns that materialize while we wait for the send control look
     * indistinguishable from the reply created by this job. That is especially
     * common on a tool-result continuation, where reopening the existing chat
     * races its virtualized history. Snapshotting here means every turn the page
     * loaded before our click is history, not a candidate response.
     */
    const baseline = new Map(turnIds().map(id => [id, assistantText(id) ?? ""]));
    const previousPromptIds = new Set(acceptedPrompts().map(x => x.id));
    // Native turns must not fall back to arbitrary assistant nodes when this
    // page has not yet rendered the new accepted user prompt.
    const requirePromptAnchor = nativeSubmit;
    let dilPromptId = null;
    const findDILAnchor = () => {
      const match = acceptedPromptAnchor(previousPromptIds, prompt, options.verifiedPromptId?.(), options.requiredApp);
      if (match) {
        if (dilPromptId && dilPromptId !== match.id) throw new Error("ChatGPT accepted prompt identity changed");
        dilPromptId = match.id;
      }
      return match;
    };

    /* Clicking send is not the same as the page accepting the prompt.
     *
     * A click that the app ignores leaves the prompt sitting in the composer,
     * and the turn then waits out its whole timeout for a reply that was never
     * requested - which looks, from outside, exactly like the model being slow.
     * Wait for the page to show that it took the prompt, and retry the click a
     * couple of times before reporting it as a rejected submission.
     */
    /* Positive submission evidence only.
     *
     * A composer disappearing or being cleared is NOT proof of submission.
     * ChatGPT can replace the composer while a resumed/new page hydrates; that
     * used to make an ignored click look accepted and the worker then waited
     * forever for a response to a prompt the site never received.
     *
     * The evidence below all require the page/network to have acted on this
     * attempt: a new user turn, generation, a new/changed assistant turn, a
     * fresh-conversation route, or network activity after the click while the
     * composer no longer contains our prompt.
     */
    const conversationBeforeSubmit = currentConversationId();
    let networkActivityBeforeSubmit = options?.networkActivityAt?.() ?? null;
    const submissionEvidence = () => {
      if (nativeSubmit && findDILAnchor()) return {kind: "accepted-prompt"};

      const userTurnId = newestSubmittedUserTurnId(baseline, nativeSubmit ? prompt : null, options.requiredApp);
      if (userTurnId) return {kind: "user-turn", userTurnId};
      // For native actions, only a matching accepted prompt identifies this
      // submission. Network activity or cleared input cannot identify it.
      if (nativeSubmit) return null;
      // A generic busy marker can be present during hydration even while
      // the prompt is still sitting unsent in the composer.
      const currentComposer = getComposer();
      const currentText = currentComposer ? (currentComposer.value ?? currentComposer.textContent ?? "") : "";
      if (!options?.submitControl && isGenerating() && !currentText.includes(prompt.slice(0, 32))) {
        return {kind: "generating"};
      }
      const assistantChanged = turnIds().some(id => {
        const text = assistantText(id);
        return Boolean(text) && (!baseline.has(id) || baseline.get(id) !== text);
      });
      const cleared = Boolean(currentComposer) && !String(currentText).trim();
      if (assistantChanged && !requirePromptAnchor && (!nativeSubmit || cleared)) return {kind: "assistant-turn"};
      const conversationNow = currentConversationId();
      if (!nativeSubmit && conversationNow != null && conversationNow !== conversationBeforeSubmit) {
        return {kind: "conversation-route"};
      }
      const current = getComposer();
      const composerText = current ? (current.value ?? current.textContent ?? "") : "";
      const networkNow = options?.networkActivityAt?.() ?? null;
      const networkAdvanced =
        networkNow != null
        && (networkActivityBeforeSubmit == null || networkNow > networkActivityBeforeSubmit);
      if (networkAdvanced && (nativeSubmit ? cleared : !composerText.includes(prompt.slice(0, 32)))) {
        return {kind: "network-and-cleared"};
      }
      return null;
    };

    /* Never submit a composer the user has typed into since we wrote to it.
     *
     * The automation window is meant to be untouched, but it is a real browser
     * window and the user can reach it. Sending then would put their keystrokes
     * into an automated turn, and put our prompt into their conversation.
     * Trusted events are user input; synthetic ones are ours.
     */
    let userTouchedComposer = false;
    const noteUserInput = event => { if (event && event.isTrusted) userTouchedComposer = true; };
    for (const name of ["keydown", "paste", "input"]) {
      try { target.addEventListener(name, noteUserInput, true); } catch (_) {}
    }
    const releaseComposerWatch = () => {
      for (const name of ["keydown", "paste", "input"]) {
        try { target.removeEventListener(name, noteUserInput, true); } catch (_) {}
      }
    };

    let acceptedEvidence = null;
    let submitAttempts = 0;
    // Direct CDP can issue a real browser click. An uncertain native click
    // must not be retried: the page may already have accepted the request.
    const maxSubmitAttempts = nativeSubmit ? 1 : 3;
    for (let attempt = 0; attempt < maxSubmitAttempts && acceptedEvidence == null && deadline.remainingMs() > 0; ++attempt) {
      if (userTouchedComposer) {
        releaseComposerWatch();
        throw new Error("ChatGPT composer was edited by the user after the prompt was written; refusing to submit");
      }
      // Cancelling while the page has not taken the prompt is the cleanest
      // possible cancellation: nothing was submitted, so there is nothing
      // uncertain about it.
      if (options?.isCancelled?.()) {
        releaseComposerWatch();
        return {
          text: "", responseIdentity: "chatgpt-cancelled",
          conversationId: currentConversationId(), cancelled: true,
          stoppedGeneration: stopGeneration(SELECTORS.stop),
        };
      }

      /* Re-acquire everything for every retry. A hydration/rerender can detach
       * the exact composer/button nodes that looked valid on the previous
       * attempt. Reusing those nodes is the intermittent "click did nothing"
       * failure seen in live Edge automation. */
      if (attempt > 0) {
        const evidenceBeforeRetry = submissionEvidence();
        if (evidenceBeforeRetry) {
          acceptedEvidence = evidenceBeforeRetry;
          break;
        }
        target = await waitWithinDeadline(
          () => firstVisible(SELECTORS.composer),
          2500,
          "ChatGPT composer unavailable while retrying submission"
        );
        setComposer(target, prompt);
        send = await waitWithinDeadline(
          () => sendControl(target) || firstVisible(SELECTORS.send),
          2500,
          "ChatGPT send control unavailable while retrying submission"
        );
        // The network baseline belongs to this exact retry, not to unrelated
        // hydration/background traffic that happened after the prior click.
        networkActivityBeforeSubmit = options?.networkActivityAt?.() ?? networkActivityBeforeSubmit;
      }

      submitAttempts = attempt + 1;
      if (nativeSubmit) {
        options.onPhase?.("submit");
        await options.submitControl(send, SELECTORS.send, target, composerSelectors);
        options.onPhase?.("confirm-submit");
      }
      else send.click();
      try {
        acceptedEvidence = await waitWithinDeadline(
          submissionEvidence, nativeSubmit ? 30000 : 3500, "submission produced no positive evidence"
        );
      } catch (_) {
        /* One fallback before the next full reacquire/rewrite cycle. React's
         * form handler can accept requestSubmit even when an element click was
         * swallowed by a transient overlay. Never invoke it after positive
         * evidence: that would risk a duplicate prompt. */
        if (!nativeSubmit && deadline.remainingMs() > 0 && submissionEvidence() == null) {
          const form = target?.closest?.("form");
          try {
            if (form?.requestSubmit && send?.form === form) form.requestSubmit(send);
            else if (form?.requestSubmit) form.requestSubmit();
          } catch (_) { /* the next attempt will reacquire fresh controls */ }
          try {
            acceptedEvidence = await waitWithinDeadline(
              submissionEvidence, 1500, "requestSubmit produced no positive evidence"
            );
          } catch (_) { /* full retry below */ }
        }
      }
    }
    releaseComposerWatch();
    if (acceptedEvidence == null) {
      const reason = deadline.remainingMs() <= 0
        ? "ChatGPT did not accept the submitted prompt before the submission deadline expired: "
        : "ChatGPT did not accept the submitted prompt after verified retries: ";
      throw new Error(reason + describeControls(target));
    }
    options?.onSubmitted?.({attempts: submitAttempts, evidence: acceptedEvidence.kind});
    options.onPhase?.("response");

    /* Anchor this job to the user turn the page just created.
     *
     * Long resumed chats can continue hydrating old history even after the
     * composer and send button are ready. Baseline-only attribution therefore
     * still sees old assistant turns as fresh. The submitted user turn gives a
     * stronger ordering boundary: history belongs before it, this job's reply
     * belongs after it. If a future UI stops exposing user turns, the bounded
     * wait falls back to the baseline logic below.
     */
    let submittedUserTurnId =
      acceptedEvidence?.kind === "user-turn" ? acceptedEvidence.userTurnId : null;
    if (submittedUserTurnId == null && !dilPromptId) {
      try {
        submittedUserTurnId = await waitWithinDeadline(
          () => (nativeSubmit && findDILAnchor()) ? "dil-prompt" : newestSubmittedUserTurnId(baseline, nativeSubmit ? prompt : null, options.requiredApp), 2000, "submitted user turn not visible yet"
        );
      } catch (_) { /* baseline fallback remains available */ }
    }

    /* Give up on inactivity, not on elapsed time.
     *
     * A fixed deadline is the wrong signal: a long reasoning turn can
     * legitimately run past any constant, and killing it while the page is
     * visibly still working reports a failure that did not happen. What
     * actually indicates a stuck turn is the page doing nothing - no new text
     * and no generating indicator - for a while.
     *
     * The absolute cap remains only as a backstop against a turn that never
     * ends at all.
     */
    const requestedIdleLimit = Number(options?.idleTimeoutMs ?? 90000);
    const idleLimitMs = nativeSubmit && options.unboundedResponse ? Infinity : (Number.isFinite(requestedIdleLimit) ? Math.max(1000, requestedIdleLimit) : 90000);
    // Counted so a stall can say whether the unthrottled clock was reaching us
    // at all. If a turn stalls with zero ticks, the clock is the fault; if it
    // stalls despite ticks, the fault is in what we do when we wake.
    let tickCount = 0;
    let wakeCount = 0;
    const hardDeadline = nativeSubmit && options.eventDrivenResponse ? Infinity : deadline.deadlineAt;
    let lastActivityAt = Date.now();
    let lastNetworkActivityAt = null;
    let lastSeenText = null;
    let boundId = null;
    // Progress is reported by a DOM observer rather than by this loop, because
    // the loop's timer is throttled while the automation window is hidden.
    let stopObserving = null;
    // Cancellation is checked inside the poll loop: clicking stop ends
    // generation in the page, and whatever text exists is returned as partial.
    const checkCancelled = () => {
      if (!options?.isCancelled?.()) return null;
      const stopped = stopGeneration(SELECTORS.stop);
      return {
        text: boundId != null ? (assistantText(boundId) ?? "") : "",
        responseIdentity: boundId ?? "chatgpt-cancelled",
        conversationId: currentConversationId?.() ?? null,
        cancelled: true,
        stoppedGeneration: stopped,
      };
    };
    if (submittedUserTurnId === "dil-prompt") submittedUserTurnId = null;
    let lastReported = null;
    const gate = createCompletionGate({stabilityMs: options?.completionStabilityMs ?? 1200, requireTerminal: nativeSubmit});
    let terminalEvidence = null;
    const activity = createActivityWaiter();
    // A document that goes hidden stops being painted, and this site renders
    // its reply progressively, so the turn has to be able to say that happened.
    const visibility = watchVisibility();
    let maxEvaluateMs = 0;
    // A tick pushed from the background worker is an unthrottled clock: a reply
    // that has finished produces no more mutations to wake us with.
    if (options?.onTick) options.onTick(() => { tickCount += 1; activity.notify(); });
    const release = () => { activity.stop(); visibility.stop(); if (stopObserving) stopObserving(); };
    while (Date.now() < hardDeadline && Date.now() - lastActivityAt < idleLimitMs) {
      const evaluateStartedAt = Date.now();
      options?.onResponsePoll?.();
      // Reasoning can be active before the assistant response node exists.
      if (isGenerating()) lastActivityAt = Date.now();
      const networkAt = options?.networkActivityAt?.();
      if (networkAt != null && networkAt !== lastNetworkActivityAt) {
        lastNetworkActivityAt = networkAt;
        lastActivityAt = Math.max(lastActivityAt, networkAt);
      }
      /* A turn this job created, or an old one that only just finished drawing.
       *
       * A continued conversation renders its earlier turns lazily, so a turn
       * that was empty when the baseline was taken fills in afterwards and its
       * text changes. Counted the same as a fresh reply, that reads as a second
       * new answer and the turn is refused as ambiguous -- seen live on the
       * first continued conversation that got this far.
       *
       * An id absent from the baseline did not exist when we submitted, so it
       * is unambiguously ours. Only when there is no such turn does a changed
       * existing turn count, which is what the "Thinking" placeholder swap
       * needs. */
      const fresh = [];
      const changed = [];
      const turns = turnElements();
      if (nativeSubmit && submittedUserTurnId == null) submittedUserTurnId = newestSubmittedUserTurnId(baseline, prompt, options.requiredApp);
      const anchorIndex = submittedUserTurnId == null
        ? -1
        : turns.findIndex(turn => turnId(turn) === submittedUserTurnId);
      const dilAnchor = nativeSubmit ? findDILAnchor() : null;
      const candidateTurns = dilAnchor
        ? turns.filter(turn => dilAnchor.container.contains(turn) && turnRole(turn) === "assistant")
        : anchorIndex >= 0 ? turns.slice(anchorIndex + 1)
        : requirePromptAnchor ? [] : turns;
      for (const turn of candidateTurns) {
        const id = turnId(turn);
        if (!id) continue;
        const text = assistantText(id);
        if (!text) continue;
        // Once the submitted user turn is visible, DOM order is authoritative:
        // only assistant turns after that anchor can belong to this job.
        if (dilAnchor || anchorIndex >= 0) { fresh.push({id, text}); continue; }
        if (!baseline.has(id)) { fresh.push({id, text}); continue; }
        if (baseline.get(id) !== text) changed.push({id, text});
      }
      const candidates = fresh.length ? fresh : changed;
      if (boundId != null && (assistantText(boundId) === null || (dilAnchor && !candidateTurns.some(t => turnId(t) === boundId)))) {
        /* The turn we bound to is gone.
         *
         * ChatGPT shows a "Thinking" placeholder turn and then replaces it with
         * the real answer under a DIFFERENT data-turn-id. Staying bound to the
         * placeholder means assistantText() returns null forever, no completion
         * signal ever arrives, and the turn hangs until its timeout with the
         * answer sitting finished on screen. Observed live: progress stopped at
         * "Thinking" and the reply was never seen.
         */
        boundId = null;
        if (stopObserving) { stopObserving(); stopObserving = null; }
      }
      if (boundId == null) {
        if (candidates.length > 1) throw new Error("ambiguous ChatGPT response: multiple new assistant turns");
        if (candidates.length === 1) boundId = candidates[0].id;
      }
      // Checked after binding, not before: a cancel arriving before the first
      // successful bind would otherwise discard a reply that is already on
      // screen and report an empty result.
      const cancelled = checkCancelled();
      if (cancelled) {
        release();
        return cancelled;
      }
      const finishedAt = options?.replyFinishSignal?.();
      const streamSaysDone = finishedAt?.site === "chatgpt"
        && finishedAt.sawDone === true
        && Number.isFinite(finishedAt.at)
        && Date.now() - finishedAt.at >= (options?.streamFinishGraceMs ?? 1200);
      if (boundId == null && streamSaysDone && !requirePromptAnchor) {
        // The page may never paint a new assistant node in a background tab.
        // The matching conversation stream is turn-scoped by content.js and
        // the runtime decoder will use its captured body as the response.
        release();
        return {
          text: "",
          responseIdentity: "chatgpt-stream",
          conversationId: currentConversationId(),
          diagnostics: {
            submitAttempts, submitEvidence: acceptedEvidence?.kind ?? null,
            ticksReceived: tickCount, loopIterations: wakeCount,
            maxEvaluateMs, waiter: activity.stats(),
            pageState: visibility.state, settledBy: "stream",
          },
        };
      }
      if (boundId != null) {
        // A long conversation may retain a visible "Continue generating"
        // button on an older response. Searching the whole document and
        // clicking it before binding the new response traps this job in the
        // loop forever. Only continue the assistant turn created by this job.
        const boundTurns = turnElements().filter(el => turnId(el) === boundId);
        const continueButton = boundTurns.length === 1
          ? findButtonByText(/continue generating/i, boundTurns[0])
          : null;
        if (continueButton) {
          continueButton.click();
          await activity.wait(500);
          continue;
        }
        if (onProgress && stopObserving === null && boundTurns.length === 1) {
          const observedId = boundId;
          // Scoped to this reply: observing the whole document would re-scan it
          // on every unrelated mutation the page makes.
          stopObserving = observeText(
            () => assistantText(observedId),
            text => { lastReported = text; onProgress(text); },
            {target: boundTurns[0]},
          );
        }
        const text = assistantText(boundId);
        // "No stop control" is negative evidence only: it also vanishes between
        // a tool phase and the text that follows. Treat any generating
        // indicator as still active.
        const active = isGenerating();
        // Either the reply growing or the site saying it is working counts as
        // the turn being alive, and resets the idle clock.
        if (active || text !== lastSeenText) {
          lastActivityAt = Date.now();
          lastSeenText = text;
        }
        // A response is eligible to settle because it exists, not because it
        // happens to be JSON. Focused answers and local models may use Markdown.
        const hasResponse = Boolean(text && text.trim());
        // The matching reply stream can finish while the hidden page is frozen.
        terminalEvidence = nativeSubmit && boundTurns.length === 1
          ? responseTerminalEvidence(boundTurns[0], dilAnchor) : null;
        const pageSettled = gate.observe({text, active, hasResponse, terminalEvidence});
        const settled = pageSettled ?? (!requirePromptAnchor && streamSaysDone ? {text: text ?? ""} : null);
        if (settled) {
          maxEvaluateMs = Math.max(maxEvaluateMs, Date.now() - evaluateStartedAt);
          const diagnostics = {
            submitAttempts, submitEvidence: acceptedEvidence?.kind ?? null,
            ticksReceived: tickCount, loopIterations: wakeCount,
            maxEvaluateMs, waiter: activity.stats(), completionCandidateAgeMs: gate.candidateAgeMs,
            pageState: visibility.state,
            anchoredResponse: Boolean(dilAnchor || anchorIndex >= 0),
            terminalEvidence,
            // Which of the two said the turn was over, so a page that is never
            // painted shows up as the norm it is rather than as a mystery.
            settledBy: pageSettled ? "page" : "stream",
          };
          release();
          return {
            text: settled.text, responseIdentity: boundId,
            conversationId: currentConversationId(), diagnostics,
          };
        }
      }
      maxEvaluateMs = Math.max(maxEvaluateMs, Date.now() - evaluateStartedAt);
      // Woken by a mutation or a background tick; the delay is only a floor.
      wakeCount += 1;
      const waitMs = gate.remainingMs == null ? 500 : Math.max(1, Math.min(500, gate.remainingMs));
      await activity.wait(waitMs);
    }
    release();
    /* A timeout that only says "timed out" cannot be diagnosed without
     * reproducing it, and this one is intermittent. Report what the adapter
     * could actually see. Shapes and counts only - never page text, which
     * carries the user's content. */
    const newTurns = turnIds().filter(id => {
      const text = assistantText(id);
      return Boolean(text) && (!baseline.has(id) || baseline.get(id) !== text);
    });
    const boundText = boundId != null ? assistantText(boundId) : null;
    const idleFor = Math.round((Date.now() - lastActivityAt) / 1000);
    const stallReason = Date.now() >= hardDeadline ? "absolute limit" : `no activity for ${idleFor}s`;
    throw new Error(`ChatGPT response stalled (${stallReason}); ` + JSON.stringify({
      boundId: boundId != null ? "bound" : "unbound",
      boundTurnStillPresent: boundId != null
        ? turnElements().some(el => turnId(el) === boundId)
        : null,
      boundTextChars: boundText == null ? null : boundText.length,
      pageState: visibility.state,
      boundTextComplete: boundText != null && looksLikeCompleteJson(boundText),
      newTurnCount: newTurns.length,
      newTurnsWithText: newTurns.filter(id => assistantText(id)).length,
      generating: isGenerating(),
      lastNetworkActivityAgeMs: lastNetworkActivityAt == null ? null : Date.now() - lastNetworkActivityAt,
      terminalEvidence,
      candidatePending: gate.pending,
      completionCandidateAgeMs: gate.candidateAgeMs,
      submitAttempts,
      submitEvidence: acceptedEvidence?.kind ?? null,
      ticksReceived: tickCount,
      loopIterations: wakeCount,
      maxEvaluateMs,
      waiter: activity.stats(),
      idleSeconds: idleFor,
    }));
  }

  globalThis.FancyGPTSites = globalThis.FancyGPTSites ?? {};
  globalThis.FancyGPTSites.chatgpt = {managedComposerHasPrompt,
    id: "chatgpt",
    freshUrl: "https://chatgpt.com/?temporary-chat=true",
    healthCheck,
    executeTurn
  };
})();
