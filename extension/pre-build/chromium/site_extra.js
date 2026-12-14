/* Shared DOM adapter engine for MCP-only sites. Site policy and selectors live
 * in site_<id>.js so one site's UI update stays isolated. */
(() => {
  const kit = globalThis.FancyGPTSiteKit;
  const {visible, firstVisible, firstEnabled, composerHasPrompt, waitFor, setComposer, stopGeneration, observeText,
         createCompletionGate, createActivityWaiter} = kit;

  const visibleNodes = selectors => {
    // One site can change markup between old and new messages during a UI
    // rollout. Returning only the first selector that matched meant an old
    // message hid the new response forever (observed on Kimi). A combined CSS
    // query keeps every matching response in document order and deduplicates
    // nodes matched by more than one fallback.
    try {
      return [...document.querySelectorAll(selectors.join(","))]
        .filter(node => node.getClientRects().length);
    } catch (_) {
      return [];
    }
  };
  const textOf = node => {
    const raw = typeof kit.readLiveText === "function"
      ? kit.readLiveText(node)
      : (node?.innerText ?? node?.textContent ?? "");
    return String(raw ?? "").trim();
  };
  const thinkingOnly = text => {
    const value = String(text ?? "").trim();
    return value.length <= 120 && /^(thinking|reasoning|analyzing|searching|思考中|正在思考)[.…。\s]*$/i.test(value);
  };

  const submitComposer = async (composer, selectors, deadline) => {
    // Give reactive UIs a moment to enable/render their send control after the
    // input event. Kimi uses a clickable div container, while Grok currently
    // exposes a normal button.
    const enabledControl = () => {
      const roots = [composer.closest?.("form"), document].filter(Boolean);
      for (const root of roots) {
        for (const selector of selectors) {
          const matches = [...root.querySelectorAll(selector)].filter(node =>
            visible(node) && !node.disabled && node.getAttribute?.("aria-disabled") !== "true"
          );
          if (matches.length === 1) return matches[0];
        }
      }
      return null;
    };
    let send = null;
    try {
      send = await deadline.wait(enabledControl, 5000, "enabled send control unavailable");
    } catch (error) {
      if (deadline.remainingMs() <= 0) throw error;
    }
    if (send) { send.click(); return true; }
    const form = composer.closest?.("form");
    if (form?.requestSubmit) { form.requestSubmit(); return true; }
    composer.focus?.();
    for (const type of ["keydown", "keypress", "keyup"]) {
      composer.dispatchEvent(new KeyboardEvent(type, {
        key: "Enter", code: "Enter", keyCode: 13, which: 13,
        bubbles: true, cancelable: true, composed: true,
      }));
    }
    return true;
  };

  function createAdapter(id, config) {
    const hostOk = () => config.hosts.includes(location.hostname);
    const responseNodes = () => visibleNodes(config.responses).filter(node =>
      !(config.excludeResponses ?? []).some(selector => node.closest?.(selector))
    );
    const isGenerating = () => Boolean(
      firstVisible(config.stop) || firstVisible(config.generating ?? ['[aria-busy="true"]'])
    );
    const conversationId = () => location.pathname.split('/').filter(Boolean).at(-1) || null;

    async function healthCheck() {
      // React/Lexical sites can reach document "interactive" well before the
      // chat composer hydrates. A synchronous probe made Grok fail in 1.6s
      // with zero inputs even though the page was still starting.
      let composer = null;
      if (hostOk()) {
        try { composer = await waitFor(() => firstVisible(config.composer), 12000, "composer unavailable"); }
        catch (_) {}
      }
      const genericInputs = [...document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]')];
      const visibleGenericInputs = genericInputs.filter(node => Boolean(node.getClientRects?.().length));
      const loginControls = document.querySelectorAll(
        'a[href*="login" i], a[href*="sign-in" i], button[data-testid*="login" i], button[data-testid*="sign-in" i]'
      ).length;
      return {
        ok: Boolean(composer), reason: composer ? "ready" : "composer-unavailable", build: kit.build,
        probe: {
          path: location.pathname, readyState: document.readyState,
          genericInputs: genericInputs.length, visibleGenericInputs: visibleGenericInputs.length,
          loginControls, titleSuggestsAuth: /log\s*in|sign\s*in/i.test(document.title),
        },
      };
    }

    async function executeTurn(prompt, timeoutMs, onProgress, options = {}) {
      if (!hostOk()) throw new Error(`FancyGPT ${id} adapter loaded on unexpected host`);
      const deadline = kit.createDeadline(timeoutMs, id);
      const waitWithinDeadline = deadline.wait;
      let composer = await waitWithinDeadline(() => firstVisible(config.composer), 20000, `${id} composer unavailable; sign in first`);
      if (config.prepareConversation) {
        await config.prepareConversation({options, waitFor: waitWithinDeadline, firstVisible});
        // Mode switches are SPA navigations on Grok. React replaces the whole
        // composer while the old element remains a valid-looking JS object;
        // writing to that detached node submits an empty turn. Resolve it again
        // only after the requested conversation mode has settled.
        composer = await waitWithinDeadline(() => firstVisible(config.composer), 10000, `${id} composer unavailable after mode switch`);
      }
      if (options?.continuing) {
        // On a resumed conversation the composer hydrates before the old
        // messages. Taking the baseline immediately made the previous answer
        // appear "new" and return its old request_id. Wait until history has
        // stopped changing before submitting the continuation.
        let signature = null;
        let stableSince = Date.now();
        await waitWithinDeadline(() => {
          const nodes = responseNodes();
          const next = `${nodes.length}:${nodes.map(node => textOf(node).length).join(",")}`;
          if (next !== signature) { signature = next; stableSince = Date.now(); }
          return Date.now() - stableSince >= 1200;
        }, 10000, `${id} conversation history did not settle`);
      }
      const baselineNodes = new Map(responseNodes().map(node => [node, textOf(node)]));
      const baseline = baselineNodes.size;
      const expectedRequestId = String(prompt).match(/"request_id"\s*:\s*"([A-Za-z0-9_-]+)"/)?.[1] ?? null;
      if (options.fillComposer && options.submitControl) {
        // Direct browser input never falls back to synthetic Enter or
        // requestSubmit. Both are ambiguous on modern reactive editors.
        let send = null;
        for (let attempt = 0; attempt < 3 && !send && deadline.remainingMs() > 0; ++attempt) {
          composer = await waitWithinDeadline(() => firstVisible(config.composer), 3000, id + " composer unavailable");
          await options.fillComposer(composer, prompt, config.composer);
          try {
            send = await waitWithinDeadline(() => {
              const current = firstVisible(config.composer);
              if (!composerHasPrompt(current, prompt)) return null;
              composer = current;
              return firstEnabled(config.send, current.closest?.("form") ?? document) ?? firstEnabled(config.send);
            }, 3500, id + " send not enabled or composer did not retain prompt");
          } catch (error) {
            if (attempt === 2 || deadline.remainingMs() <= 0) throw error;
          }
        }
        if (!send) throw new Error(id + " native send unavailable");
        const stopBefore = Boolean(firstVisible(config.stop));
        // Snapshot after hydration/fill, before the only click.
        baselineNodes.clear();
        for (const node of responseNodes()) baselineNodes.set(node, textOf(node));
        await options.submitControl(send, config.send, composer, config.composer);
        const evidence = await waitWithinDeadline(() => {
          const current = firstVisible(config.composer);
          const cleared = Boolean(current) && !String(current.value ?? current.textContent ?? "").trim();
          if (!stopBefore && firstVisible(config.stop) && cleared) return "stop-and-cleared";
          if (cleared && responseNodes().some(node => !baselineNodes.has(node) || textOf(node) !== baselineNodes.get(node))) return "response-and-cleared";
          return null;
        }, 12000, id + " submission produced no positive evidence");
        options?.onSubmitted?.({evidence});
      } else {
        setComposer(composer, prompt);
        await submitComposer(composer, config.send, deadline);
        options?.onSubmitted?.();
      }

      const gate = createCompletionGate({stabilityMs: options?.completionStabilityMs ?? 1500});
      const activity = createActivityWaiter();
      let lastText = null;
      let lastActivity = Date.now();
      let lastNetworkActivityAt = null;
      if (options?.onTick) options.onTick(() => activity.notify());
      const latest = () => {
        const nodes = responseNodes();
        // Structured FancyGPT prompts carry a unique request id. Prefer it
        // over DOM identity because Grok virtualizes/reuses assistant nodes in
        // resumed threads. This cannot bind to an earlier response.
        if (expectedRequestId) {
          const exact = nodes.filter(node => textOf(node).includes(expectedRequestId));
          if (exact.length) {
            const raw = textOf(exact[exact.length - 1]);
            const text = config.cleanResponse ? config.cleanResponse(raw) : raw;
            return text && !thinkingOnly(text) ? text : null;
          }
        }
        const candidates = nodes.filter(node =>
          !baselineNodes.has(node) || textOf(node) !== baselineNodes.get(node)
        );
        if (!candidates.length) return null;
        const raw = textOf(candidates[candidates.length - 1]);
        const text = config.cleanResponse ? config.cleanResponse(raw) : raw;
        return text && !thinkingOnly(text) ? text : null;
      };
      const stopObserving = onProgress ? observeText(latest, onProgress) : null;
      const release = () => { activity.stop(); if (stopObserving) stopObserving(); };
      const requestedIdleLimit = Number(options?.idleTimeoutMs ?? 90000);
      const idleLimitMs = Number.isFinite(requestedIdleLimit) ? Math.max(1000, requestedIdleLimit) : 90000;
      while (Date.now() < deadline.deadlineAt && Date.now() - lastActivity < idleLimitMs) {
        const networkAt = options?.networkActivityAt?.();
        if (networkAt != null && networkAt !== lastNetworkActivityAt) {
          lastNetworkActivityAt = networkAt;
          lastActivity = Math.max(lastActivity, networkAt);
        }
        if (options?.isCancelled?.()) {
          const stopped = stopGeneration(config.stop);
          release();
          return {text: latest() ?? "", responseIdentity: `${id}-${baseline + 1}`,
                  conversationId: options?.temporary ? null : conversationId(),
                  cancelled: true, stoppedGeneration: stopped};
        }
        const text = latest();
        // Some sites replace or rename their Stop control frequently. Bytes
        // arriving from the model are authoritative evidence that generation
        // is still active and prevent the completion gate from returning a
        // stable-looking prefix.
        const active = isGenerating()
          || (lastNetworkActivityAt != null && Date.now() - lastNetworkActivityAt < 1200);
        if (active || text !== lastText) { lastActivity = Date.now(); lastText = text; }
        if (gate.observe({text, active, hasResponse: Boolean(text && text.trim())})) {
          release();
          return {text, responseIdentity: `${id}-${baseline + 1}`,
                  conversationId: options?.temporary ? null : conversationId()};
        }
        await activity.wait(gate.remainingMs == null ? 500 : Math.max(1, Math.min(500, gate.remainingMs)));
      }
      release();
      throw new Error(`${id} response stalled or exceeded its deadline`);
    }

    globalThis.FancyGPTSites = globalThis.FancyGPTSites ?? {};
    globalThis.FancyGPTSites[id] = {id, freshUrl: config.freshUrl, healthCheck, executeTurn};
  }

  globalThis.FancyGPTCreateGenericSite = createAdapter;
})();
