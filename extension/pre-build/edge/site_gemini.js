/* Gemini site adapter. Owns every gemini.google.com DOM assumption.
 *
 * The shared kit supplies everything that is not site-specific; what lives here
 * is the selector set, how a reply is identified, and how a conversation id is
 * read back. Those are the parts that drift when the site changes, which is why
 * they are isolated to this file.
 */
(() => {
  const kit = globalThis.FancyGPTSiteKit;
  const {firstVisible, firstEnabled, composerHasPrompt, waitFor, setComposer, stopGeneration,
         observeText, createCompletionGate, createActivityWaiter} = kit;

  const SELECTORS = {
    nativeComposer: ['rich-textarea .ql-editor[contenteditable="true"][role="textbox"]', 'div[contenteditable="true"][role="textbox"]'],
    composer: [
      'rich-textarea div[contenteditable="true"]',
      'div[contenteditable="true"][role="textbox"]',
      "textarea",
    ],
    // Structural anchors first, because matching aria-label text only works in
    // the languages we happen to have listed: a Spanish or French UI matched
    // none of them and the turn failed as "send control unavailable".
    send: [
      "button.send-button",
      'button[data-test-id="send-button"]',
      'button[aria-label*="Send" i]',
      'button[aria-label*="Gửi" i]',
    ],
    stop: [
      "button.stop-button",
      'button[data-test-id="stop-button"]',
      'button[aria-label*="Stop" i]',
      'button[aria-label*="Dừng" i]',
    ],
    responses: ["message-content.model-response-text", "model-response"],
    // Other ways the page says it is still working, beyond the stop control.
    generating: [
      '[aria-busy="true"]',
      "model-thoughts[data-thinking='true']",
      ".response-loading",
      "mat-progress-bar",
    ],
  };

  // Quill canonicalizes the editor after fill and removes its terminal
  // paragraph newline, and Gemini converts @mentions (e.g. @CustomCommander)
  // into <span class="inline-chip" data-chip-raw-text="@CustomCommander">.
  // Reconstruct exact rich-text nodes + chip raw text without fuzzy whitespace
  // collapsing, and use the same rule before and after trial click.
  function geminiComposerHasPrompt(element, prompt) {
    const isQuill = Boolean(element?.matches?.(".ql-editor"));
    if (composerHasPrompt(element, prompt, isQuill)) return true;
    if (!element) return false;
    const normalize = value => String(value ?? "").replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ");
    const expected = normalize(prompt);
    if (!expected) return false;
    const blocks = [...(element.childNodes ?? [])];
    if (!blocks.length || !blocks.every(node => /^(P|DIV)$/i.test(node.tagName ?? ""))) {
      return false;
    }
    let hasChip = false;
    const readBlock = block => {
      const children = [...(block.childNodes ?? [])];
      if (!children.length) return block.textContent ?? "";
      let out = "";
      for (const child of children) {
        if (child.nodeType === 3) {
          out += child.nodeValue ?? "";
        } else if (child.tagName === "BR" && !block.textContent) {
          // Empty paragraph placeholder BR.
        } else if (child.getAttribute?.("data-chip-raw-text") != null) {
          hasChip = true;
          out += String(child.getAttribute("data-chip-raw-text"));
        } else {
          return null;
        }
      }
      return out;
    };
    const lines = [];
    for (const block of blocks) {
      const line = readBlock(block);
      if (line === null) return false;
      lines.push(line);
    }
    if (!hasChip) return false;
    const actual = normalize(lines.join("\n"));
    return actual === expected || (isQuill && expected.endsWith("\n") && actual === expected.slice(0, -1));
  }

  function currentConversationId() {
    const match = location.pathname.match(/^\/app\/([a-zA-Z0-9-]+)/);
    return match ? match[1] : null;
  }

  /* Is the page still working on this turn?
   *
   * The stop control alone is not enough: it also disappears between a search
   * or tool phase and the text that follows. A selector that does not match
   * contributes nothing, so listing several costs nothing.
   */
  function isGenerating() {
    return Boolean(firstVisible(SELECTORS.stop) || firstVisible(SELECTORS.generating));
  }

  function responseNodes() {
    for (const selector of SELECTORS.responses) {
      const found = [...document.querySelectorAll(selector)];
      if (found.length) return found;
    }
    return [];
  }

  /* Site chrome that reads as text but is not part of the reply.
   *
   * innerText on the response element drags in action buttons ("Copy", "Good
   * response"), reasoning panels ("Show thinking"), citation lists and draft
   * switchers. None of that came from the model, and all of it corrupts the
   * envelope the gateway has to parse.
   */
  const CHROME_SELECTORS = [
    "button",
    "[role=\"button\"]",
    "[role=\"toolbar\"]",
    "model-thoughts",
    "sources-list",
    "message-actions",
    ".action-bar",
    ".thought-panel",
  ];

  function readWithoutChrome(root) {
    const chrome = new Set();
    for (const selector of CHROME_SELECTORS) {
      let matches = [];
      try { matches = [...root.querySelectorAll(selector)]; } catch (_) { continue; }
      for (const node of matches) chrome.add(node);
    }
    // Read the parts that are not chrome, rather than string-subtracting the
    // chrome afterwards: the same words can legitimately appear in the reply.
    // readLiveText does the reading so that a hidden tab still yields live text
    // and a fenced block keeps its line breaks and leading indentation.
    return globalThis.FancyGPTSiteKit.readLiveText(root, {skip: chrome});
  }

  function latestResponseText(baselineCount) {
    const nodes = responseNodes();
    // Bind to the reply this turn produced, never to whatever is on screen: an
    // existing conversation is already full of earlier answers.
    if (nodes.length <= baselineCount) return null;
    const node = nodes[nodes.length - 1];
    // The response element wraps the answer in the site's own chrome -- an
    // attribution line such as "Gemini said" -- which is not part of what the
    // model replied and must not reach the parser.
    const content = node.querySelector("message-content") ?? node;
    // Read the whole response. Returning a lone code block used to discard
    // useful prose before/after it whenever an answer contained one example.
    const text = readWithoutChrome(content);
    return text || null;
  }

  function queryTurns() {
    return [...document.querySelectorAll("user-query")].map(query => {
      const container = query.closest(".conversation-container");
      const text = query.querySelector(".query-text");
      return {id: container?.getAttribute("id") || null, container, query, text};
    }).filter(x => x.text);
  }

  function submittedQuery(previousIds, previousNodes, prompt) {
    const normalize = text => String(text ?? "").replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ").trim();
    const turns = queryTurns();
    const isHistory = x => previousIds.has(x.id) || previousNodes.has(x.query);
    const lastKnown = turns.findLastIndex(isHistory);
    if ((previousIds.size || previousNodes.size) && lastKnown < 0) return null;
    const matches = turns.slice(lastKnown + 1).filter(x => {
      if (isHistory(x)) return false;
      const lines = [...x.text.querySelectorAll(".query-text-line")];
      const text = lines.length ? lines.map(line => line.textContent).join("\n") : x.text.textContent;
      return normalize(text) === normalize(prompt);
    });
    if (matches.length > 1) throw new Error("ambiguous Gemini submitted query");
    return matches[0] ?? null;
  }

  // Measured on live Gemini: message-actions is inserted into the bound
  // model-response when generation finishes. Do not treat a quiet prefix
  // or an unrelated query's actions as completion.
  function responseTerminalEvidence(turn) {
    if (!turn?.id) return null;
    const model = turn.container?.querySelector("model-response");
    const actions = model?.querySelector("message-actions");
    if (!actions || !kit.visible(actions)) return null;
    return [...actions.querySelectorAll("button")].some(b =>
      kit.visible(b) && !b.disabled && b.getAttribute("aria-disabled") !== "true")
      ? "bound-message-actions" : null;
  }

  function responseInQueryTurn(turn) {
    // An optimistic query may be rendered before the server assigns an ID.
    // It proves the page took the input, but does not authorize returning an
    // unbound answer or the previous conversation's text.
    if (!turn?.id) return null;
    const model = turn.container?.querySelector("model-response");
    if (!model) return null;
    const content = model.querySelector("message-content") ?? model;
    return readWithoutChrome(content) || null;
  }

  async function settledResponseCount(continuing, deadline) {
    if (!continuing) return responseNodes().length;
    // Gemini hydrates an existing thread after the composer becomes available.
    // A baseline captured before that hydration mistakes the previous answer for
    // the reply to the new prompt.
    await deadline.wait(
      () => responseNodes().length || null,
      15000,
      "Gemini conversation history did not load",
    );
    let lastCount = -1;
    let stableSince = Date.now();
    const settleDeadline = Math.min(deadline.deadlineAt, Date.now() + 10000);
    // Its own deadline. This loop once tested the turn's `hardDeadline` and
    // idle clock, neither of which exists here, so resuming a conversation
    // threw a ReferenceError before the prompt was ever sent -- while starting
    // a fresh one, which never reaches this function, worked perfectly.
    while (Date.now() < settleDeadline && deadline.remainingMs() > 0) {
      const count = responseNodes().length;
      if (count !== lastCount) {
        lastCount = count;
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= 1500) {
        return count;
      }
      await kit.sleep(Math.min(200, deadline.remainingMs()));
    }
    return responseNodes().length;
  }

  async function healthCheck() {
    if (location.hostname !== "gemini.google.com") {
      return {ok: false, reason: "unexpected-host", build: kit.build};
    }
    const composer = firstVisible(globalThis.FancyGPTDirectTransport ? SELECTORS.nativeComposer : SELECTORS.composer);
    return {
      ok: Boolean(composer),
      reason: composer ? "ready" : "composer-unavailable",
      build: kit.build,
    };
  }

  async function executeTurn(prompt, timeoutMs, onProgress, options = {}) {
    if (location.hostname !== "gemini.google.com") {
      throw new Error("FancyGPT Gemini adapter loaded on unexpected host");
    }
    const deadline = kit.createDeadline(timeoutMs, "Gemini");
    const waitWithinDeadline = deadline.wait;
    const nativeSubmit = typeof options?.submitControl === "function";
    const composerSelectors = nativeSubmit ? SELECTORS.nativeComposer : SELECTORS.composer;
    const getComposer = () => firstVisible(composerSelectors);
    const composer = await waitWithinDeadline(getComposer, 20000, "Gemini composer unavailable; sign in first");
    let baselineCount;
    if (nativeSubmit && options.continuing) {
      options.onPhase?.("history");
      await kit.settleHistory(() => queryTurns().map(x => x.id).filter(Boolean), deadline, "Gemini");
      baselineCount = responseNodes().length;
    } else {
      baselineCount = await settledResponseCount(Boolean(options.continuing), deadline);
    }

    // An established editor drops a single write, so keep writing until the send
    // control appears -- that control is the only reliable acknowledgement that
    // the editor accepted the text.
    let send = null;
    let target = composer;
    if (nativeSubmit) {
      const ready = await kit.prepareNativeComposer(prompt, deadline, getComposer,
        current => firstEnabled(SELECTORS.send, current.closest("form") ?? document) ?? firstEnabled(SELECTORS.send),
        composerSelectors, options, "Gemini", geminiComposerHasPrompt);
      target = ready.composer;
      send = ready.send;
      baselineCount = responseNodes().length;
    }
    for (let attempt = 0; !nativeSubmit && attempt < 6 && !send && deadline.remainingMs() > 0; ++attempt) {
      target = firstVisible(SELECTORS.composer) || composer;
      if (options.fillComposer) await options.fillComposer(target, prompt, SELECTORS.composer);
      else setComposer(target, prompt);
      try {
        send = await waitWithinDeadline(
          () => {
            const current = firstVisible(SELECTORS.composer);
            if (options.fillComposer && !composerHasPrompt(current, prompt)) return null;
            target = current || target;
            return firstEnabled(SELECTORS.send, target.closest("form") ?? document) ?? firstEnabled(SELECTORS.send);
          },
          2500,
          "send control not ready yet",
        );
      } catch (_) {
        if (deadline.remainingMs() > 0) {
          await new Promise(resolve => setTimeout(resolve, Math.min(600, deadline.remainingMs())));
        }
      }
    }
    if (!send) {
      const reason = deadline.remainingMs() <= 0
        ? "Gemini turn timed out while waiting for send control: "
        : "Gemini send control unavailable: ";
      throw new Error(
        reason + JSON.stringify({
          path: location.pathname,
          composerChars: (target?.textContent ?? "").length,
          sendMatches: SELECTORS.send.map(s => document.querySelectorAll(s).length),
        }),
      );
    }
    const previousQueries = queryTurns();
    const previousQueryIds = new Set(previousQueries.map(x => x.id).filter(Boolean));
    const previousQueryNodes = new Set(previousQueries.map(x => x.query));
    let submittedQueryId = null;
    const currentQuery = () => {
      const match = submittedQuery(previousQueryIds, previousQueryNodes, prompt);
      if (match?.id) {
        if (submittedQueryId && submittedQueryId !== match.id) throw new Error("Gemini query identity changed");
        submittedQueryId = match.id;
      }
      return match;
    };
    const beforeNetwork = options.networkActivityAt?.() ?? null;
    const stopBefore = Boolean(firstVisible(SELECTORS.stop));
    if (nativeSubmit) {
      options.onPhase?.("submit");
      await options.submitControl(send, SELECTORS.send, target, composerSelectors);
      options.onPhase?.("confirm-submit");
    }
    else send.click();
    const confirmStartedAt = Date.now();
    const accepted = await waitWithinDeadline(() => {
      if (nativeSubmit) {
        const query = currentQuery();
        if (query) return query.id ? "user-query" : "pending-user-query";
        // If the editor still retains our complete prompt after a bounded
        // period, report the ambiguous submit rather than resending it.
        // If the editor cleared and the page is creating the conversation,
        // do not prematurely consume the user's remaining turn budget.
        if (Date.now() - confirmStartedAt >= 30000 && geminiComposerHasPrompt(getComposer(), prompt)) {
          throw new Error("Gemini submit uncertain: composer still retains the prompt");
        }
        return null;
      }
      const current = getComposer();
      const cleared = Boolean(current) && !String(current.value ?? current.textContent ?? "").trim();
      if (responseNodes().length > baselineCount && !nativeSubmit) return "new-response";
      if (!stopBefore && firstVisible(SELECTORS.stop) && cleared) return "stop-and-cleared";
      const network = options.networkActivityAt?.() ?? null;
      if (network != null && (beforeNetwork == null || network > beforeNetwork) && cleared) return "network-and-cleared";
      // Preserve the legacy extension behavior; direct native actions require
      // actual response/generation evidence, not merely an empty editor.
      if (!options.submitControl && (cleared || isGenerating())) return "legacy-page-activity";
      return null;
    // A cleared editor is not acceptance, but a delayed pending query
    // should get the rest of the caller's existing absolute turn budget.
    }, nativeSubmit ? deadline.remainingMs() : 5000, "Gemini submission produced no positive evidence");
    options?.onSubmitted?.({evidence: accepted});
    options.onPhase?.("response");

    // Give up on inactivity rather than elapsed time: a long reasoning turn
    // can legitimately outrun any fixed deadline, and the page is the thing
    // that knows whether it is still working.
    const requestedIdleLimit = Number(options?.idleTimeoutMs ?? 90000);
    const idleLimitMs = nativeSubmit && options.unboundedResponse ? Infinity : (Number.isFinite(requestedIdleLimit) ? Math.max(1000, requestedIdleLimit) : 90000);
    const hardDeadline = nativeSubmit && options.eventDrivenResponse ? Infinity : deadline.deadlineAt;
    let lastActivityAt = Date.now();
    let lastNetworkActivityAt = null;
    let lastSeenText = null;
    const readReply = () => nativeSubmit ? responseInQueryTurn(currentQuery()) : latestResponseText(baselineCount);
    let lastReported = null;
    const gate = createCompletionGate({stabilityMs: options?.completionStabilityMs ?? 1200, requireTerminal: nativeSubmit});
    let terminalEvidence = null;
    const activity = createActivityWaiter();
    let tickCount = 0;
    let loopIterations = 0;
    let maxEvaluateMs = 0;
    // An unthrottled clock from the background worker: a finished reply
    // produces no further mutations to wake this loop with.
    if (options?.onTick) options.onTick(() => { tickCount += 1; activity.notify(); });
    // Driven by DOM mutations, because this loop's timer is throttled while the
    // automation window is hidden.
    const stopObserving = onProgress
      ? observeText(
          readReply,
          text => { lastReported = text; onProgress(text); },
        )
      : null;
    const release = () => { activity.stop(); if (stopObserving) stopObserving(); };
    while (Date.now() < hardDeadline && Date.now() - lastActivityAt < idleLimitMs) {
      const evaluateStartedAt = Date.now();
      options?.onResponsePoll?.();
      const networkAt = options?.networkActivityAt?.();
      if (networkAt != null && networkAt !== lastNetworkActivityAt) {
        lastNetworkActivityAt = networkAt;
        lastActivityAt = Math.max(lastActivityAt, networkAt);
      }
      if (options?.isCancelled?.()) {
        const stopped = stopGeneration(SELECTORS.stop);
        release();
        return {
          text: readReply() ?? "",
          responseIdentity: submittedQueryId ? "gemini-query-" + submittedQueryId : "gemini-response-" + (baselineCount + 1),
          conversationId: currentConversationId(),
          cancelled: true,
          stoppedGeneration: stopped,
        };
      }
      const boundQuery = nativeSubmit ? currentQuery() : null;
      const text = nativeSubmit ? responseInQueryTurn(boundQuery) : readReply();
      terminalEvidence = nativeSubmit ? responseTerminalEvidence(boundQuery) : null;
      // The stop control also vanishes between a search or tool phase and the
      // text that follows, so its absence alone must not end the turn.
      const active = isGenerating();
      if (active || text !== lastSeenText) {
        lastActivityAt = Date.now();
        lastSeenText = text;
      }
      const hasResponse = Boolean(text && text.trim());
      const finishedAt = options?.replyFinishSignal?.();
      const streamSaysDone = finishedAt?.site === "gemini"
        && finishedAt.sawDone === true
        && Number.isFinite(finishedAt.at)
        && Date.now() - finishedAt.at >= (options?.streamFinishGraceMs ?? 1200);
      const pageSettled = gate.observe({text, active, hasResponse, terminalEvidence});
      if (pageSettled || (!nativeSubmit && streamSaysDone)) {
        maxEvaluateMs = Math.max(maxEvaluateMs, Date.now() - evaluateStartedAt);
        const diagnostics = {
          ticksReceived: tickCount, loopIterations,
          maxEvaluateMs, waiter: activity.stats(), completionCandidateAgeMs: gate.candidateAgeMs,
          anchoredResponse: Boolean(submittedQueryId),
          terminalEvidence,
        };
        release();
        return {
          text: text ?? "",
          responseIdentity: submittedQueryId ? "gemini-query-" + submittedQueryId : "gemini-response-" + (baselineCount + 1),
          conversationId: currentConversationId(),
          diagnostics: {...diagnostics, submitEvidence: accepted, settledBy: pageSettled ? "page" : "stream"},
        };
      }
      maxEvaluateMs = Math.max(maxEvaluateMs, Date.now() - evaluateStartedAt);
      // Woken by a mutation or a background tick; the delay is only a floor.
      loopIterations += 1;
      const waitMs = gate.remainingMs == null ? 500 : Math.max(1, Math.min(500, gate.remainingMs));
      await activity.wait(waitMs);
    }
    release();
    const idleFor = Math.round((Date.now() - lastActivityAt) / 1000);
    throw new Error((Date.now() >= hardDeadline
        ? "Gemini response exceeded the absolute limit; "
        : `Gemini response stalled: no activity for ${idleFor}s; `)
      + JSON.stringify({
        ticksReceived: tickCount, loopIterations, maxEvaluateMs,
        waiter: activity.stats(), terminalEvidence, candidatePending: gate.pending,
        lastNetworkActivityAgeMs: lastNetworkActivityAt == null ? null : Date.now() - lastNetworkActivityAt,
        completionCandidateAgeMs: gate.candidateAgeMs,
      }));
  }

  globalThis.FancyGPTSites = globalThis.FancyGPTSites ?? {};
  globalThis.FancyGPTSites.gemini = {
    id: "gemini",
    freshUrl: "https://gemini.google.com/app",
    healthCheck,
    composerHasPrompt: geminiComposerHasPrompt,
    executeTurn,
  };
})();
