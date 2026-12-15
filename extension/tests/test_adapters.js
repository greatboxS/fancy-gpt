/* End-to-end tests of the real adapters against a scripted page.
 *
 * These execute executeTurn itself, so a change that breaks how a turn is
 * submitted, observed, settled or cancelled fails here rather than in a live
 * browser run.
 */
const {loadAdapters, test, assert, assertEqual, rejects, report} = require("./harness.js");
const {StubElement} = require("./dom_stub.js");

// These are test-only wait overrides; production keeps 1.2-1.5s quiet windows.
globalThis.__fancyAdapterTestDefaults = {
  completionStabilityMs: 40,
  streamFinishGraceMs: 40,
};

const ENVELOPE = '{"type":"message","text":"done"}';
const ENVELOPE_WITH_REFS =
  '{"type":"outcome","edit":{"old_ref":"E1-OLD","new_ref":"E1-NEW"}}';

function chatgptPage() {
  const composer = new StubElement("div", {contentEditable: "true", id: "prompt-textarea"});
  const send = new StubElement("button", {"data-testid": "send-button"});
  document.body.append(composer);
  document.body.append(send);
  document._composerTarget = composer;
  return {composer, send};
}

/* Reveal a reply the way the page does: after the prompt has been sent.
 * Creating it synchronously would put it in the adapter's baseline, where it is
 * correctly ignored as pre-existing. */
function replyAfterSend(id, text, delayMs = 60) {
  return new Promise(resolve => setTimeout(() => resolve(assistantTurn(id, text)), delayMs));
}

function assistantTurn(id, text) {
  const turn = new StubElement("div", {
    "data-turn-id": id, "data-message-author-role": "assistant", text,
  });
  document.body.append(turn);
  return turn;
}

function userTurn(id, text) {
  const turn = new StubElement("div", {
    "data-turn-id": id, "data-message-author-role": "user", text,
  });
  document.body.append(turn);
  return turn;
}

function stopControl() {
  const stop = new StubElement("button", {"data-testid": "stop-button"});
  document.body.append(stop);
  return stop;
}

function chatgptResponseActions() {
  const actions = new StubElement("div", {"data-markdown-copy":""});
  actions.append(new StubElement("button", {"aria-pressed":"false"}));
  actions.append(new StubElement("button", {"aria-haspopup":"menu"}));
  return actions;
}

function geminiResponseActions() {
  const actions = new StubElement("message-actions");
  actions.append(new StubElement("button", {"aria-label":"Copy"}));
  return actions;
}

async function main() {

  await test("managed ChatGPT composer validates exact text nodes, not rendered URL spacing", async () => {
    loadAdapters(["site_chatgpt.js"]);
    const verify = globalThis.FancyGPTSites.chatgpt.managedComposerHasPrompt;
    const make = ({missing = false, extraSpace = false, duplicateChip = false, spacerCount = 1} = {}) => {
      const composer = new StubElement("div", {id: "prompt-textarea", contentEditable: "true"});
      const first = new StubElement("p");
      first.append(new StubElement("span", {"app-mention-name": "customcommander", text: "CustomCommander"}));
      if (duplicateChip) first.append(new StubElement("span", {"app-mention-name": "customcommander", text: "CustomCommander"}));
      first.append(new StubElement("span", {text: " ".repeat(spacerCount)}));
      first.append(new StubElement("span", {text: 'json={"url":"'}));
      first.append(new StubElement("a", {text: (extraSpace ? " " : "") + "https://example.test/a"}));
      first.append(new StubElement("span", {text: '"}'}));
      const next = new StubElement("p", {text: missing ? "payload partia" : "payload partial"});
      composer.append(first);
      composer.append(next);
      return composer;
    };
    const prompt = 'json={"url":"https://example.test/a"}\npayload partial';
    assert(verify(make(), prompt, "CustomCommander"), "exact semantic text nodes validate despite rendered link spacing");
    assert(verify(make({spacerCount:2}), prompt, "CustomCommander"), "native mention and keyboard may each contribute one leading separator");
    assert(!verify(make({spacerCount:3}), prompt, "CustomCommander"), "extra third separator must fail");
    assert(!verify(make({extraSpace:true}), prompt, "CustomCommander"), "real inserted space changes the prompt and must fail");
    assert(!verify(make({missing:true}), prompt, "CustomCommander"), "truncated draft must fail");
    assert(!verify(make({duplicateChip:true}), prompt, "CustomCommander"), "ambiguous app mention must fail");
    assert(!verify(make(), prompt+" more", "CustomCommander"), "wrong request must fail");
    assert(!verify(make(), prompt, "OtherApp"), "other app must fail");
  });

  await test("chatgpt timeout includes composer submission readiness", async () => {
    loadAdapters(["site_chatgpt.js"]);
    const {send} = chatgptPage();
    send.hidden = true;
    const startedAt = Date.now();
    let error = null;
    try {
      await globalThis.FancyGPTSites.chatgpt.executeTurn("PROMPT-DEADLINE", 350, null, {});
    } catch (caught) { error = caught; }
    assert(error && /timed out|unavailable/i.test(error.message), "the missing send control is reported");
    assert(Date.now() - startedAt < 700, "pre-submit waits share the turn deadline");
  });

  await test("gemini timeout includes composer submission readiness", async () => {
    loadAdapters(["site_gemini.js"], "gemini.google.com");
    const composer = new StubElement("div", {contentEditable: "true", role: "textbox"});
    const send = new StubElement("button", {class: "send-button"});
    send.hidden = true;
    document.body.append(composer);
    document.body.append(send);
    document._composerTarget = composer;
    const startedAt = Date.now();
    let error = null;
    try {
      await globalThis.FancyGPTSites.gemini.executeTurn("PROMPT-DEADLINE", 350, null, {});
    } catch (caught) { error = caught; }
    assert(error && /timed out|unavailable/i.test(error.message), "the missing send control is reported");
    assert(Date.now() - startedAt < 700, "pre-submit waits share the turn deadline");
  });

  await test("glm timeout includes send-control readiness", async () => {
    loadAdapters(["site_extra.js", "site_glm.js"], "chat.z.ai");
    const composer = new StubElement("textarea");
    const send = new StubElement("button", {class: "send-button"});
    send.hidden = true;
    document.body.append(composer);
    document.body.append(send);
    document._composerTarget = composer;
    const startedAt = Date.now();
    let error = null;
    try {
      await globalThis.FancyGPTSites.glm.executeTurn("PROMPT-DEADLINE", 350, null, {});
    } catch (caught) { error = caught; }
    assert(error && /deadline|unavailable/i.test(error.message), "the missing send control is reported");
    assert(Date.now() - startedAt < 700, "pre-submit waits share the turn deadline");
  });

  for (const [site, host, scripts] of [
    ["gemini", "gemini.google.com", ["site_gemini.js"]],
    ["glm", "chat.z.ai", ["site_extra.js", "site_glm.js"]],
  ]) {
    await test(site + " waits for enabled Send then submits through native action once", async () => {
      loadAdapters(scripts, host);
      const composer = site === "glm" ? new StubElement("textarea", {value: ""}) :
        new StubElement("div", {contentEditable: "true", role: "textbox"});
      const send = new StubElement("button", {class: "send-button", "aria-label": "Send Message", "aria-disabled": "true"});
      document.body.append(composer); document.body.append(send);
      let clicks = 0, accepted = 0;
      const result = await globalThis.FancyGPTSites[site].executeTurn("NATIVE-PROMPT", 3000, null, {
        fillComposer: async (el, text) => {
          if (site === "glm") el.value = text; else el.setText(text);
          setTimeout(() => send.setAttribute("aria-disabled", "false"), 50);
        },
        submitControl: async (el, selectors, target, inputSelectors) => {
          assertEqual(el.getAttribute("aria-disabled"), "false", "native click waits for enabled");
          assert(target === composer && selectors.length && inputSelectors.length, "site owns locator selection");
          clicks++;
          if (site === "glm") composer.value = ""; else composer.setText("");
          setTimeout(() => {
            if (site === "glm") {
              document.body.append(new StubElement("div", {class: "markdown", text: "Native reply"}));
            } else {
              const container = new StubElement("div", {class: "conversation-container", id: "synthetic-turn"});
              const query = new StubElement("user-query");
              query.append(new StubElement("div", {class: "query-text", text: "NATIVE-PROMPT"}));
              container.append(query);
              document.body.append(container);
              setTimeout(() => {
                const model = new StubElement("model-response", {text:"Native reply"});
                model.append(geminiResponseActions());
                container.append(model);
              }, 100);
            }
          }, 50);
        },
        onSubmitted: () => { accepted++; },
      });
      assertEqual(result.text, "Native reply", "read the new reply");
      assertEqual(clicks, 1, "one native click");
      assertEqual(send.clicks, 0, "no synthetic fallback");
      assertEqual(accepted, 1, "one confirmed submit");
    });

    await test(site + " does not accept cleared editor alone or retry uncertain native click", async () => {
      loadAdapters(scripts, host);
      const composer = site === "glm" ? new StubElement("textarea", {value: ""}) :
        new StubElement("div", {contentEditable: "true", role: "textbox"});
      const send = new StubElement("button", {class: "send-button", "aria-label": "Send Message"});
      document.body.append(composer); document.body.append(send);
      let clicks = 0, accepted = 0, error = null;
      try {
        await globalThis.FancyGPTSites[site].executeTurn("NATIVE-PROMPT", 700, null, {
          fillComposer: async (el, text) => { if (site === "glm") el.value = text; else el.setText(text); },
          submitControl: async () => { clicks++; if (site === "glm") composer.value = ""; else composer.setText(""); },
          onSubmitted: () => { accepted++; },
        });
      } catch (caught) { error = caught; }
      assert(error && /positive evidence/.test(error.message), "cleared editor is not submit evidence");
      assertEqual(clicks, 1, "never retry uncertain click");
      assertEqual(accepted, 0, "must not report submitted");
    });
  }

  await test("gemini accepts pending user query but waits for bound response", async () => {
    loadAdapters(["site_gemini.js"], "gemini.google.com");
    const composer = new StubElement("div", {contentEditable:"true", role:"textbox"});
    const send = new StubElement("button", {class:"send-button"});
    document.body.append(composer); document.body.append(send);
    let submittedAt = null, confirmed = null, clicks = 0;
    const result = await globalThis.FancyGPTSites.gemini.executeTurn("PENDING-PROMPT", 4000, null, {
      fillComposer: async (el, text) => el.setText(text),
      submitControl: async () => {
        clicks++; composer.setText(""); submittedAt = Date.now();
        const root = new StubElement("div", {class:"conversation-container"});
        const query = new StubElement("user-query");
        query.append(new StubElement("div", {class:"query-text", text:"PENDING-PROMPT"}));
        root.append(query); document.body.append(root);
        // A pending model node, even with text, cannot complete before
        // the actual conversation container has an ID.
        const model = new StubElement("model-response", {text:"PREMATURE"});
        root.append(model);
        setTimeout(() => {
          assert(confirmed && confirmed.evidence === "pending-user-query", "pending query was observed");
          model.setText("BOUND-PREFIX");
          root.setAttribute("id", "assigned-turn");
          // Even a long quiet prefix with a valid query ID is not completion.
          setTimeout(() => {
            model.setText("BOUND");
            model.append(geminiResponseActions());
          }, 450);
        }, 450);
      },
      onSubmitted: evidence => { confirmed = evidence; },
    });
    assertEqual(result.text,"BOUND","response waits for identity and terminal actions");
    assertEqual(result.diagnostics.terminalEvidence,"bound-message-actions","explicit bound end state");
    assertEqual(result.responseIdentity,"gemini-query-assigned-turn","bind official container");
    assertEqual(clicks,1,"no duplicate submit");
  });

  // -- MCP-only adapters: site_extra.js, site_grok.js, site_kimi.js,
  // site_glm.js --------------------------------------------------------------
  for (const [site, host] of [["grok", "grok.com"], ["kimi", "www.kimi.com"], ["glm", "chat.z.ai"]]) {
    await test(`${site} exposes a healthy composer adapter`, async () => {
      loadAdapters(["site_extra.js", `site_${site}.js`], host);
      document.body.append(new StubElement("textarea"));
      const result = await globalThis.FancyGPTSites[site].healthCheck();
      assert(result.ok, `${site} composer should be detected`);
    });
  }

  await test("grok temporary turns activate and verify native Private Chat", async () => {
    loadAdapters(["site_extra.js", "site_grok.js"], "grok.com");
    const composer = new StubElement("textarea");
    const send = new StubElement("button", {"data-testid": "send-button", "aria-disabled": "true"});
    const privateChat = new StubElement("a", {"aria-label": "Switch to Private Chat"});
    document.body.append(composer);
    document.body.append(send);
    document.body.append(privateChat);
    document._composerTarget = composer;
    let privateComposer = null;
    privateChat.onclick = () => {
      privateChat.remove();
      composer.remove();
      privateComposer = new StubElement("textarea");
      privateComposer.dispatchEvent = event => {
        if (event.type === "input") send.setAttribute("aria-disabled", "false");
        return true;
      };
      document.body.append(privateComposer);
      document._composerTarget = privateComposer;
      document.body.append(new StubElement("div", {
        text: "This chat won't appear in your history and will not be used to train models.",
      }));
    };
    send.onclick = () => setTimeout(() => document.body.append(new StubElement("div", {
      "data-testid": "assistant-message", text: ENVELOPE,
    })), 20);
    const result = await globalThis.FancyGPTSites.grok.executeTurn(
      "PROMPT", 3000, null, {temporary: true},
    );
    assertEqual(privateChat.clicks, 1, "native Private Chat control is clicked once");
    assertEqual(composer.innerText, "", "detached normal composer is not used");
    assertEqual(privateComposer.innerText, "PROMPT", "prompt reaches the replacement private composer");
    assertEqual(result.conversationId, null, "a private turn is never persisted as a binding");
  });

  await test("glm returns Markdown with a code block and ignores hidden stale busy state", async () => {
    loadAdapters(["site_extra.js", "site_glm.js"], "chat.z.ai");
    const composer = new StubElement("textarea");
    const send = new StubElement("button", {class: "send-button"});
    const hiddenBusy = new StubElement("div", {"aria-busy": "true"});
    hiddenBusy.hidden = true;
    document.body.append(composer);
    document.body.append(send);
    document.body.append(hiddenBusy);
    document._composerTarget = composer;
    send.onclick = () => composer.setText("");

    const running = globalThis.FancyGPTSites.glm.executeTurn("PROMPT-GLM", 6000, null, {});
    setTimeout(() => {
      const response = new StubElement("div", {class: "markdown"});
      response.append(new StubElement("div", {text: "Before the example."}));
      const pre = new StubElement("pre");
      pre.append(new StubElement("code", {text: "console.log('local')"}));
      response.append(pre);
      response.append(new StubElement("div", {text: "After the example."}));
      document.body.append(response);
    }, 50);
    const result = await running;
    assert(result.text.includes("Before the example."), "leading prose is preserved");
    assert(result.text.includes("console.log('local')"), "code is preserved");
    assert(result.text.includes("After the example."), "trailing prose is preserved");
  });

  // -- ChatGPT: a normal turn ------------------------------------------------
  await test("chatgpt submits the prompt and returns the settled reply", async () => {
    loadAdapters(["site_chatgpt.js"]);
    const {composer, send} = chatgptPage();
    const adapter = globalThis.FancyGPTSites.chatgpt;

    const running = adapter.executeTurn("PROMPT-A", 8000, null, {});
    // The page reveals the reply only after the prompt was sent.
    setTimeout(() => {
      assertEqual(composer.innerText, "PROMPT-A", "prompt must reach the composer");
      assert(send.clicks === 1, "send must be clicked exactly once");
      assistantTurn("turn-1", ENVELOPE);
    }, 50);

    const result = await running;
    assertEqual(result.text, ENVELOPE, "returned text");
    assertEqual(result.responseIdentity, "turn-1", "bound to the turn it created");
    assert(result.diagnostics?.waiter, "successful turns expose waiter diagnostics");
    assert(typeof result.diagnostics.maxEvaluateMs === "number", "evaluation cost is measured");
  });

  await test("chatgpt returns a completed matching stream when no assistant node is painted", async () => {
    loadAdapters(["site_chatgpt.js"]);
    const {composer, send} = chatgptPage();
    send.onclick = () => {
      composer.setText("");
      userTurn("user-hidden-stream", "PROMPT-HIDDEN");
    };
    const adapter = globalThis.FancyGPTSites.chatgpt;
    let finishedAt = null;
    const running = adapter.executeTurn("PROMPT-HIDDEN", 8000, null, {
      replyFinishSignal: () => finishedAt,
    });
    setTimeout(() => {
      finishedAt = {
        site: "chatgpt", path: "/backend-api/conversation", sawDone: true, at: Date.now(),
      };
    }, 50);
    const result = await running;
    assertEqual(result.text, "", "the DOM is not fabricated when it never painted the response");
    assertEqual(result.responseIdentity, "chatgpt-stream", "the completed stream binds the response");
    assertEqual(result.diagnostics.settledBy, "stream");
  });

  await test("chatgpt settles stable Markdown without requiring JSON", async () => {
    loadAdapters(["site_chatgpt.js"]);
    chatgptPage();
    const adapter = globalThis.FancyGPTSites.chatgpt;
    const markdown = "# Local model answer\\n\\nThe result is **usable** and needs no JSON wrapper.";
    const running = adapter.executeTurn("PROMPT-MARKDOWN", 8000, null, {});
    await replyAfterSend("turn-markdown", markdown);
    const result = await running;
    assertEqual(result.text, markdown, "the complete Markdown answer is returned unchanged");
    assertEqual(result.responseIdentity, "turn-markdown", "the response remains bound to its new turn");
  });

  await test("chatgpt binds a new DIL response identity and uses native input only once", async () => {
    loadAdapters(["site_chatgpt.js"]);
    const {composer, send} = chatgptPage();
    document.body.append(new StubElement("div", {
      "data-dil-response": "", "data-dil-message-id": "old-message", text: "OLD",
    }));
    let fills = 0, submits = 0;
    const result = await globalThis.FancyGPTSites.chatgpt.executeTurn("PROMPT-DIL", 8000, null, {
      fillComposer: async (element, prompt) => { fills++; element.setText(prompt); },
      submitControl: async element => {
        submits++; element.click(); composer.setText("");
        setTimeout(() => {
          const turn = new StubElement("div", {"data-content-search-turn-key":"new-turn"});
          const accepted = new StubElement("div", {"data-accepted-prompt-id":"new-prompt"});
          const bubble = new StubElement("div", {"data-user-message-bubble":""});
          bubble.append(new StubElement("div", {"data-search-result-target":"", text:"PROMPT-DIL"}));
          accepted.append(bubble);
          turn.append(accepted);
          const promptActions = new StubElement("div", {"data-markdown-copy":""});
          promptActions.append(new StubElement("button", {"aria-label":"Copy message"}));
          turn.append(promptActions);
          const response = new StubElement("div", {"data-dil-response":"", "data-dil-message-id":"new-message", text:"QUIET PREFIX"});
          turn.append(response);
          document.body.append(turn);
          setTimeout(() => {
            response.setText("DIL reply.");
            turn.append(chatgptResponseActions());
          }, 450);
        }, 50);
      },
    });
    assertEqual(result.responseIdentity, "dil:new-message", "bind only the new DIL response");
    assertEqual(result.text, "DIL reply.", "return final text, not a quiet prefix");
    assertEqual(result.diagnostics.terminalEvidence, "bound-assistant-actions","assistant toolbar is the end signal");
    assertEqual(fills, 1, "native fill only once");
    assertEqual(submits, 1, "native click only once");
  });

  await test("chatgpt matches a collapsed long user bubble by observed request identity", async () => {
    loadAdapters(["site_chatgpt.js"]);
    const {composer} = chatgptPage();
    const prompt = "prefix-" + "long input ".repeat(2000);
    let observed = null;
    const result = await globalThis.FancyGPTSites.chatgpt.executeTurn(prompt, 5000, null, {
      fillComposer: async (el, text) => el.setText(text),
      verifiedPromptId: () => observed,
      submitControl: async () => {
        composer.setText("");
        observed = "matched-user";
        const turn = new StubElement("div", {"data-content-search-turn-key":"turn"});
        const accepted = new StubElement("div", {"data-accepted-prompt-id":"matched-user"});
        const bubble = new StubElement("div", {"data-user-message-bubble":""});
        bubble.append(new StubElement("div", {"data-search-result-target":"", text:prompt.slice(0,100)}));
        accepted.append(bubble);
        turn.append(accepted);
        turn.append(new StubElement("div", {"data-dil-response":"", "data-dil-message-id":"reply",text:"DONE"}));
        turn.append(chatgptResponseActions());
        document.body.append(turn);
      },
    });
    assertEqual(result.text, "DONE", "bind only the verified user ID even when DOM text is truncated");
  });

  await test("chatgpt native resume ignores late historical DIL turns", async () => {
    loadAdapters(["site_chatgpt.js"]);
    const {composer} = chatgptPage();
    function dilTurn(id, prompt, reply) {
      const root = new StubElement("div", {"data-content-search-turn-key":id});
      const accepted = new StubElement("div", {"data-accepted-prompt-id":id});
      const bubble = new StubElement("div", {"data-user-message-bubble":""});
      bubble.append(new StubElement("div", {"data-search-result-target":"", text:prompt}));
      accepted.append(bubble);
      root.append(accepted);
      if (reply) {
        root.append(new StubElement("div", {"data-dil-response":"", "data-dil-message-id":id+"-reply", text:reply}));
        root.append(chatgptResponseActions());
      }
      document.body.append(root);
      return root;
    }
    // A repeated identical prompt from history must not qualify as new.
    dilTurn("known", "NEW-PROMPT", "EARLIER");
    let clicks = 0;
    const result = await globalThis.FancyGPTSites.chatgpt.executeTurn("NEW-PROMPT", 5000, null, {
      continuing:true,
      fillComposer: async (el, prompt) => el.setText(prompt),
      submitControl: async () => {
        clicks++;
        composer.setText("");
        setTimeout(() => dilTurn("old", "OLD-PROMPT", "Stored."), 30);
        setTimeout(() => {
          const root = dilTurn("new", "NEW-PROMPT", null);
          setTimeout(() => {
            root.append(new StubElement("div", {"data-dil-response":"", "data-dil-message-id":"new-reply",text:"CURRENT"}));
            root.append(chatgptResponseActions());
          }, 150);
        }, 250);
      },
    });
    assertEqual(result.text, "CURRENT", "historical response must never settle the new turn");
    assertEqual(result.responseIdentity, "dil:new-reply", "bind the matching accepted user prompt");
    assertEqual(clicks, 1, "one submit");
  });

  await test("chatgpt reads message content without turn action labels", async () => {
    // The raw-text probe is a temporary bypass; this covers the real path.
    globalThis.FANCY_GPT_RAW_TEXT_PROBE = false;
    loadAdapters(["site_chatgpt.js"]);
    chatgptPage();
    const adapter = globalThis.FancyGPTSites.chatgpt;
    const running = adapter.executeTurn("PROMPT-A2", 8000, null, {});
    setTimeout(() => {
      const turn = assistantTurn("turn-1", "");
      const content = new StubElement("div", {class: "markdown", text: ENVELOPE});
      // Chromium may defer layout for an occluded tab: innerText remains at an
      // old rendered prefix while textContent already reflects the live DOM.
      Object.defineProperty(content, "innerText", {get: () => '{"type":"message","text'});
      Object.defineProperty(content, "textContent", {get: () => ENVELOPE});
      turn.append(content);
      turn.append(new StubElement("div", {text: "Copy\nGood response\nBad response"}));
    }, 50);

    const result = await running;
    assertEqual(result.text, ENVELOPE, "UI controls must not contaminate the reply");
  });

  await test("chatgpt keeps fenced block labels and indentation on their own lines", async () => {
    // The raw-text probe is a temporary bypass; this covers the real path.
    globalThis.FANCY_GPT_RAW_TEXT_PROBE = false;
    loadAdapters(["site_chatgpt.js"]);
    chatgptPage();
    const adapter = globalThis.FancyGPTSites.chatgpt;
    const running = adapter.executeTurn("PROMPT-A3", 8000, null, {});
    setTimeout(() => {
      const turn = assistantTurn("turn-1", "");
      const markdown = new StubElement("div", {class: "markdown"});
      // A real code block: the ``` fence never reaches the DOM. It renders as a
      // header label beside a Copy control, and only layout puts them on
      // separate lines -- which is exactly what textContent does not do.
      const block = (label, body) => {
        const pre = new StubElement("pre");
        const header = new StubElement("div");
        header.append(new StubElement("div", {text: label}));
        header.append(new StubElement("button", {text: "Copy"}));
        pre.append(header);
        pre.append(new StubElement("code", {text: body}));
        markdown.append(pre);
      };
      block("json", ENVELOPE_WITH_REFS);
      block("fancygpt:E1-OLD", "    def run(self):\n        return 1");
      block("fancygpt:E1-NEW", "    def run(self):\n        return 2");
      turn.append(markdown);
      turn.append(new StubElement("div", {text: "Copy\nGood response\nBad response"}));
    }, 50);

    const result = await running;
    const lines = result.text.split("\n");
    assert(lines.some(line => line === "```fancygpt:E1-OLD"),
      "a block label must open a fence the contract can find");
    assert(lines.some(line => line === "        return 1"),
      "verbatim indentation must survive extraction: " + JSON.stringify(result.text));
    assert(!/Good response/.test(result.text), "turn action labels must not leak in");
  });

  await test("chatgpt reads every content part of a split reply", async () => {
    loadAdapters(["site_chatgpt.js"]);
    chatgptPage();
    const adapter = globalThis.FancyGPTSites.chatgpt;
    const running = adapter.executeTurn("PROMPT-A4", 8000, null, {});
    setTimeout(() => {
      const turn = assistantTurn("turn-1", "");
      // ChatGPT splits one assistant turn into several content parts.
      turn.append(new StubElement("div", {class: "markdown", text: '{"type":"message",'}));
      turn.append(new StubElement("div", {class: "markdown", text: '"text":"done"}'}));
    }, 50);

    const result = await running;
    assert(result.text.includes('"text":"done"}'),
      "the later parts of a split reply must not be dropped: " + JSON.stringify(result.text));
  });

  await test("chatgpt ignores an old turn that only finishes rendering late", async () => {
    globalThis.FANCY_GPT_RAW_TEXT_PROBE = false;
    loadAdapters(["site_chatgpt.js"]);
    chatgptPage();
    // A continued conversation: an earlier reply is present but still empty,
    // so it is in the baseline with no text.
    const older = assistantTurn("turn-old", "");
    const adapter = globalThis.FancyGPTSites.chatgpt;
    const running = adapter.executeTurn("PROMPT-A5", 8000, null, {});
    setTimeout(() => {
      // It draws itself in after we submitted. That is not a second reply.
      older.setText('{"type":"message","text":"an earlier answer"}');
      assistantTurn("turn-new", ENVELOPE);
    }, 50);

    const result = await running;
    assertEqual(result.responseIdentity, "turn-new", "must bind to the turn this job created");
    assertEqual(result.text, ENVELOPE, "and return its text");
  });

  await test("chatgpt baselines resumed history after the composer becomes submit-ready", async () => {
    globalThis.FANCY_GPT_RAW_TEXT_PROBE = false;
    loadAdapters(["site_chatgpt.js"]);
    const composer = new StubElement("div", {contentEditable: "true", id: "prompt-textarea"});
    document.body.append(composer);
    document._composerTarget = composer;
    const adapter = globalThis.FancyGPTSites.chatgpt;
    const running = adapter.executeTurn("PROMPT-A6", 8000, null, {});

    setTimeout(() => {
      // The existing conversation hydrates while executeTurn is waiting for a
      // usable send control. This is history and must be inside the baseline.
      assistantTurn("turn-hydrated-old", '{"type":"message","text":"old answer"}');
      const send = new StubElement("button", {"data-testid": "send-button"});
      send.onclick = () => {
        composer.setText("");
        setTimeout(() => assistantTurn("turn-new", ENVELOPE), 40);
      };
      document.body.append(send);
    }, 60);

    const result = await running;
    assertEqual(result.responseIdentity, "turn-new", "hydrated history must not become a reply candidate");
    assertEqual(result.text, ENVELOPE, "the new assistant turn is returned");
  });

  await test("chatgpt anchors a resumed reply after the submitted user turn", async () => {
    globalThis.FANCY_GPT_RAW_TEXT_PROBE = false;
    loadAdapters(["site_chatgpt.js"]);
    const {composer, send} = chatgptPage();
    const adapter = globalThis.FancyGPTSites.chatgpt;

    send.onclick = () => {
      composer.setText("");
      // Virtualized history can materialize only after submit. This old reply
      // was absent from the baseline, but its DOM position is before our user
      // turn, so it must never compete with the new answer.
      assistantTurn("turn-old-late", '{"type":"message","text":"old hydrated answer"}');
      userTurn("turn-current-user", "PROMPT-A7");
      setTimeout(() => assistantTurn("turn-current-answer", ENVELOPE), 40);
    };

    const result = await adapter.executeTurn("PROMPT-A7", 8000, null, {});
    assertEqual(result.responseIdentity, "turn-current-answer",
      "reply attribution must be ordered after the submitted user turn");
    assertEqual(result.text, ENVELOPE, "the current answer is returned");
  });

  await test("chatgpt streams partial text through the observer", async () => {
    loadAdapters(["site_chatgpt.js"]);
    chatgptPage();
    const adapter = globalThis.FancyGPTSites.chatgpt;
    const seen = [];

    const running = adapter.executeTurn("PROMPT-B", 8000, text => seen.push(text), {
      // Keep the observer open across the three deliberately spaced updates.
      completionStabilityMs: 500,
    });
    const turn = await replyAfterSend("turn-1", '{"type":"message","text":"par');
    // The observer is attached once the adapter binds the reply, so wait for
    // the first report before simulating further rendering.
    while (seen.length === 0) await new Promise(resolve => setTimeout(resolve, 20));
    // Reads are rate limited, so renders are spaced past that interval; a page
    // that mutates faster is conflated on purpose.
    await new Promise(resolve => setTimeout(resolve, 200));
    turn.setText('{"type":"message","text":"partial');
    await new Promise(resolve => setTimeout(resolve, 200));
    turn.setText(ENVELOPE);

    await running;
    // Every observed render reached the consumer, in order, without repeats.
    assert(seen.length >= 3, `expected several progress reports, got ${seen.length}`);
    assertEqual(seen[seen.length - 1], ENVELOPE, "last report is the final text");
    assertEqual(new Set(seen).size, seen.length, "no duplicate reports");
  });

  await test("chatgpt does not settle while the stop control is visible", async () => {
    loadAdapters(["site_chatgpt.js"]);
    chatgptPage();
    const stop = stopControl();
    const adapter = globalThis.FancyGPTSites.chatgpt;

    const running = adapter.executeTurn("PROMPT-C", 8000, null, {});
    await replyAfterSend("turn-1", ENVELOPE);
    // Still streaming for a while, then quiet.
    let settledEarly = false;
    running.then(() => { settledEarly = true; }, () => {});
    await new Promise(resolve => setTimeout(resolve, 900));
    assert(settledEarly === false, "must not settle while the site says it is still generating");
    stop.remove();
    const result = await running;
    assertEqual(result.text, ENVELOPE, "settles once generation stops");
  });

  await test("chatgpt refuses an ambiguous response", async () => {
    loadAdapters(["site_chatgpt.js"]);
    chatgptPage();
    const adapter = globalThis.FancyGPTSites.chatgpt;
    const running = adapter.executeTurn("PROMPT-D", 4000, null, {});
    // Two new assistant turns: neither can be attributed to this job.
    await replyAfterSend("turn-1", ENVELOPE);
    assistantTurn("turn-2", ENVELOPE);
    await rejects(running, /ambiguous/i, "two new turns must be reported as ambiguous");
  });

  await test("chatgpt reports a missing send control instead of hanging", async () => {
    loadAdapters(["site_chatgpt.js"]);
    const composer = new StubElement("div", {contentEditable: "true", id: "prompt-textarea"});
    document.body.append(composer);
    document._composerTarget = composer;
    // No send button ever appears.
    const adapter = globalThis.FancyGPTSites.chatgpt;
    await rejects(adapter.executeTurn("PROMPT-E", 1500, null, {}), /send control unavailable/i,
      "a composer that never reveals send must fail explicitly");
  });

  await test("chatgpt reports a missing composer as a sign-in problem", async () => {
    loadAdapters(["site_chatgpt.js"]);
    const adapter = globalThis.FancyGPTSites.chatgpt;
    // An empty page is what a signed-out session looks like.
    await rejects(adapter.executeTurn("PROMPT-F", 1500, null, {}), /sign in/i,
      "a missing composer must point at authentication");
  });

  // -- ChatGPT: cancellation -------------------------------------------------
  await test("chatgpt cancellation clicks stop and returns partial text", async () => {
    loadAdapters(["site_chatgpt.js"]);
    chatgptPage();
    const stop = stopControl();
    const adapter = globalThis.FancyGPTSites.chatgpt;
    let cancelled = false;

    const running = adapter.executeTurn("PROMPT-G", 8000, null, {isCancelled: () => cancelled});
    await replyAfterSend("turn-1", '{"type":"message","text":"half');
    setTimeout(() => { cancelled = true; }, 60);

    const result = await running;
    assert(result.cancelled === true, "must report cancellation distinctly");
    assert(result.stoppedGeneration === true, "must report that stop was clicked");
    assertEqual(stop.clicks, 1, "the site's own stop control is clicked once");
    assert(result.text.includes("half"), "whatever was produced is kept");
    // Regression: cancelling before the first successful bind used to report an
    // empty result and a synthetic identity, discarding a visible reply.
    assertEqual(result.responseIdentity, "turn-1", "the reply on screen must still be identified");
  });

  await test("chatgpt cancellation before the prompt is accepted is a clean cancel", async () => {
    loadAdapters(["site_chatgpt.js"]);
    chatgptPage();
    const adapter = globalThis.FancyGPTSites.chatgpt;
    // Cancelled before the page takes the prompt: nothing was submitted, so
    // this must report cancellation rather than a rejected submission, and
    // nothing about it is uncertain.
    const result = await adapter.executeTurn("PROMPT-H", 6000, null, {isCancelled: () => true});
    assert(result.cancelled === true, "cancelled");
    assert(result.stoppedGeneration === false, "no stop control means nothing to stop");
    assertEqual(result.text, "", "no partial text existed");
  });

  await test("chatgpt cancellation after acceptance but before a reply", async () => {
    loadAdapters(["site_chatgpt.js"]);
    const {composer, send} = chatgptPage();
    send.onclick = () => {
      composer.setText("");
      userTurn("turn-cancelled-user", "PROMPT-H2");
    };
    const adapter = globalThis.FancyGPTSites.chatgpt;
    let cancelled = false;
    const running = adapter.executeTurn("PROMPT-H2", 6000, null, {isCancelled: () => cancelled});
    setTimeout(() => { cancelled = true; }, 80);
    const result = await running;
    assert(result.cancelled === true, "cancelled");
    assertEqual(result.text, "", "no reply had been produced yet");
  });

  await test("chatgpt disconnects its observer when the turn ends", async () => {
    loadAdapters(["site_chatgpt.js"]);
    chatgptPage();
    const adapter = globalThis.FancyGPTSites.chatgpt;
    const running = adapter.executeTurn("PROMPT-I", 8000, () => {}, {});
    await replyAfterSend("turn-1", ENVELOPE);
    await running;
    // An observer left attached keeps firing for the life of the page.
    assertEqual(document.observers.length, 0, "observer must be disconnected");
  });

  // -- Gemini ----------------------------------------------------------------
  await test("gemini health check reports a missing composer", async () => {
    loadAdapters(["site_gemini.js"]);
    const health = await globalThis.FancyGPTSites.gemini.healthCheck();
    assert(health.ok === false, "an empty page is not ready");
    assert(typeof health.reason === "string" && health.reason.length > 0, "a reason is required");
    assert(typeof health.build === "string", "the build must be reported so drift is detectable");
  });

  await test("chatgpt health check reports readiness and its build", async () => {
    loadAdapters(["site_chatgpt.js"]);
    chatgptPage();
    const health = await globalThis.FancyGPTSites.chatgpt.healthCheck();
    assert(health.ok === true, "a page with a composer is ready");
    assert(typeof health.build === "string" && health.build.length > 0, "build id must be reported");
  });

  await test("both adapters expose the same contract", () => {
    loadAdapters(["site_chatgpt.js", "site_gemini.js"]);
    for (const id of ["chatgpt", "gemini"]) {
      const adapter = globalThis.FancyGPTSites[id];
      assert(adapter, `${id} adapter must register itself`);
      for (const member of ["id", "freshUrl", "healthCheck", "executeTurn"]) {
        assert(adapter[member] !== undefined, `${id} must expose ${member}`);
      }
      // Defaults do not count toward Function.length, so the arity check is
      // that the first three are required and options is optional.
      assertEqual(adapter.executeTurn.length, 3,
        `${id}.executeTurn must take (prompt, timeoutMs, onProgress) with optional options`);
    }
  });

  // -- submission is verified, not assumed -----------------------------------
  await test("chatgpt retries and then reports a prompt the page never accepted", async () => {
    loadAdapters(["site_chatgpt.js"]);
    const {composer, send} = chatgptPage();
    // A send control that does nothing: the app ignores the click and the
    // prompt stays in the composer. This used to wait out the whole timeout,
    // indistinguishable from a slow model, until a human clicked submit.
    send.onclick = () => {};
    const adapter = globalThis.FancyGPTSites.chatgpt;
    await rejects(adapter.executeTurn("PROMPT-J", 8000, null, {}), /did not accept/i,
      "an ignored submission must be reported, not waited out");
    assert(send.clicks >= 2, `the click should be retried, saw ${send.clicks}`);
  });

  await test("chatgpt accepts a submission once a user turn appears", async () => {
    loadAdapters(["site_chatgpt.js"]);
    const {composer, send} = chatgptPage();
    // Clearing alone is not sufficient evidence; the page must materialize
    // the submitted user turn (or another positive acceptance signal).
    send.onclick = () => {
      composer.setText("");
      userTurn("turn-submit-user", "PROMPT-K");
    };
    const adapter = globalThis.FancyGPTSites.chatgpt;
    const running = adapter.executeTurn("PROMPT-K", 8000, null, {});
    await replyAfterSend("turn-1", ENVELOPE);
    const result = await running;
    assertEqual(result.text, ENVELOPE, "the turn completes normally");
    assertEqual(send.clicks, 1, "no retry is needed when the page accepts it");
  });

  await test("chatgpt treats an appearing stop control as acceptance", async () => {
    loadAdapters(["site_chatgpt.js"]);
    const {send} = chatgptPage();
    // Some flows keep the composer text but start generating immediately.
    send.onclick = () => stopControl();
    const adapter = globalThis.FancyGPTSites.chatgpt;
    const running = adapter.executeTurn("PROMPT-L", 8000, null, {});
    await replyAfterSend("turn-1", ENVELOPE);
    // Generation finishes, the stop control goes away.
    setTimeout(() => { const s = document.querySelectorAll('button[data-testid="stop-button"]')[0]; if (s) s.remove(); }, 100);
    const result = await running;
    assertEqual(result.text, ENVELOPE, "acceptance can be signalled by generation starting");
    assertEqual(send.clicks, 1, "no retry needed");
  });

  await test("gemini resuming a conversation reaches the composer at all", async () => {
    /* The path that only runs when continuing.
     *
     * Its loop once tested a deadline and an idle clock belonging to a
     * different function, so resuming a conversation threw a ReferenceError
     * before the prompt was ever sent -- while starting a fresh one, which
     * never reaches this code, worked perfectly. Nothing executed it, so
     * nothing said so.
     */
    loadAdapters(["site_gemini.js"], "gemini.google.com");
    const composer = new StubElement("div", {contentEditable: "true", role: "textbox"});
    document.body.append(composer);
    document._composerTarget = composer;
    // An earlier answer already on the page, as a resumed thread has.
    document.body.append(new StubElement("model-response", {text: "an earlier answer"}));

    const adapter = globalThis.FancyGPTSites.gemini;
    const running = adapter.executeTurn("PROMPT-G", 4000, null, {continuing: true});
    setTimeout(() => {
      const reply = new StubElement("model-response", {text: ENVELOPE});
      document.body.append(reply);
    }, 100);

    // Whatever it settles on, it must not die on a name that is not there.
    await running.catch(error => {
      assert(!/is not defined/.test(String(error && error.message)),
        "resuming must not fail on an undefined reference: " + error);
      return null;
    });
  });

  await test("a turn ends when the network says so, even if the page never does", async () => {
    /* The failure this exists to end.
     *
     * A hidden document stops being painted, so a reply freezes part-written
     * in the DOM while the response that carried it has long since finished.
     * Measured repeatedly: a turn in a window that lost focus waits out its
     * whole deadline holding a fragment, and reports a stall on a site that
     * answered perfectly well.
     */
    globalThis.FANCY_GPT_RAW_TEXT_PROBE = false;
    loadAdapters(["site_chatgpt.js"]);
    chatgptPage();
    // A stale stop control proves the matching network completion is authoritative.
    stopControl();
    const adapter = globalThis.FancyGPTSites.chatgpt;
    let finishedAt = null;

    const running = adapter.executeTurn("PROMPT-S", 9000, null, {
      replyFinishSignal: () => finishedAt,
    });
    setTimeout(() => {
      // Frozen mid-reply, exactly as an unpainted page leaves it.
      const turn = assistantTurn("turn-1", "");
      turn.append(new StubElement("div", {class: "markdown", text: '{"type":"message","text":"par'}));
      // And the network reports the reply is over.
      finishedAt = {
        site: "chatgpt", path: "/backend-api/conversation", sawDone: true, at: Date.now(),
      };
    }, 50);

    const result = await running;
    assert(result.text.startsWith('{"type":"message"'), "whatever the page holds is returned");
    assertEqual(result.diagnostics.settledBy, "stream", "and the turn says which one ended it");
  });

  await test("the page still decides when it is the one that is ready", async () => {
    globalThis.FANCY_GPT_RAW_TEXT_PROBE = false;
    loadAdapters(["site_chatgpt.js"]);
    chatgptPage();
    const adapter = globalThis.FancyGPTSites.chatgpt;
    // No stream at all: nothing about this changes a site we cannot observe.
    const running = adapter.executeTurn("PROMPT-T", 9000, null, {});
    setTimeout(() => {
      const turn = assistantTurn("turn-1", "");
      turn.append(new StubElement("div", {class: "markdown", text: ENVELOPE}));
    }, 50);

    const result = await running;
    assertEqual(result.text, ENVELOPE, "the complete reply is returned");
    assertEqual(result.diagnostics.settledBy, "page", "settled by the page, as before");
  });

  // -- gemini text extraction ------------------------------------------------
  await test("gemini strips the site's own chrome from the reply", async () => {
    loadAdapters(["site_gemini.js"], "gemini.google.com");
    const response = new StubElement("model-response", {});
    const content = new StubElement("message-content", {class: "model-response-text"});
    content.append(new StubElement("div", {text: "The real reply."}));
    content.append(new StubElement("button", {text: "Copy"}));
    content.append(new StubElement("model-thoughts", {text: "Show thinking: internal notes"}));
    response.append(content);
    document.body.append(response);

    const composer = new StubElement("div", {contentEditable: "true", role: "textbox"});
    const send = new StubElement("button", {class: "send-button"});
    document.body.append(composer); document.body.append(send);
    document._composerTarget = composer;

    const adapter = globalThis.FancyGPTSites.gemini;
    const running = adapter.executeTurn("P", 6000, null, {});
    setTimeout(() => {
      const reply = new StubElement("model-response", {});
      const replyContent = new StubElement("message-content", {class: "model-response-text"});
      replyContent.append(new StubElement("div", {text: ENVELOPE}));
      replyContent.append(new StubElement("button", {text: "Good response"}));
      reply.append(replyContent);
      document.body.append(reply);
    }, 60);

    const result = await running;
    // Button labels and the reasoning panel must not reach the parser.
    assert(!result.text.includes("Good response"), "action buttons must be excluded");
    assert(!result.text.includes("Show thinking"), "reasoning panels must be excluded");
    assertEqual(result.text, ENVELOPE, "only the model's own reply is returned");
  });

  await test("gemini can settle from its matching completed response when the DOM is unpainted", async () => {
    loadAdapters(["site_gemini.js"], "gemini.google.com");
    const composer = new StubElement("div", {contentEditable: "true", role: "textbox"});
    const send = new StubElement("button", {class: "send-button"});
    document.body.append(composer);
    document.body.append(send);
    document._composerTarget = composer;
    send.onclick = () => composer.setText("");
    const adapter = globalThis.FancyGPTSites.gemini;
    let finishedAt = null;
    const running = adapter.executeTurn("PROMPT-HIDDEN-GEMINI", 8000, null, {
      replyFinishSignal: () => finishedAt,
    });
    setTimeout(() => {
      finishedAt = {
        site: "gemini", path: "/_/BardChatUi/data/StreamGenerate", sawDone: true, at: Date.now(),
      };
    }, 50);
    const result = await running;
    assertEqual(result.text, "", "the adapter does not invent DOM text for an unpainted page");
    assertEqual(result.diagnostics.settledBy, "stream", "the matching response end settles the turn");
  });

  await test("gemini preserves prose around a single fenced code block", async () => {
    loadAdapters(["site_gemini.js"], "gemini.google.com");
    const composer = new StubElement("div", {contentEditable: "true", role: "textbox"});
    const send = new StubElement("button", {class: "send-button"});
    document.body.append(composer);
    document.body.append(send);
    document._composerTarget = composer;
    const adapter = globalThis.FancyGPTSites.gemini;
    const running = adapter.executeTurn("PROMPT-GEMINI-MARKDOWN", 8000, null, {});
    setTimeout(() => {
      const response = new StubElement("model-response", {});
      const content = new StubElement("message-content", {class: "model-response-text"});
      content.append(new StubElement("div", {text: "Before the example."}));
      const pre = new StubElement("pre");
      pre.append(new StubElement("code", {text: "console.log('hello')"}));
      content.append(pre);
      content.append(new StubElement("div", {text: "After the example."}));
      response.append(content);
      document.body.append(response);
    }, 60);
    const result = await running;
    assert(result.text.includes("Before the example."), "prose before code is retained");
    assert(result.text.includes("console.log('hello')"), "the fenced code is retained");
    assert(result.text.includes("After the example."), "prose after code is retained");
  });

  await test("gemini finds its controls without relying on a language", async () => {
    loadAdapters(["site_gemini.js"], "gemini.google.com");
    // A UI in a language none of the aria-labels cover.
    const composer = new StubElement("div", {contentEditable: "true", role: "textbox"});
    const send = new StubElement("button", {class: "send-button", "aria-label": "Enviar mensaje"});
    document.body.append(composer); document.body.append(send);
    const health = await globalThis.FancyGPTSites.gemini.healthCheck();
    assert(health.ok === true, "a localised UI must still be usable");
  });

  await test("chatgpt rebinds when a thinking placeholder is replaced", async () => {
    loadAdapters(["site_chatgpt.js"]);
    const {composer, send} = chatgptPage();
    send.onclick = () => composer.setText("");
    const adapter = globalThis.FancyGPTSites.chatgpt;
    const seen = [];

    const running = adapter.executeTurn("PROMPT-M", 10000, text => seen.push(text), {});
    // ChatGPT shows a placeholder turn first.
    const placeholder = await replyAfterSend("turn-thinking", "Thinking");
    await new Promise(resolve => setTimeout(resolve, 250));
    // Then replaces it with the real answer under a different turn id.
    placeholder.remove();
    assistantTurn("turn-answer", ENVELOPE);

    const result = await running;
    // Staying bound to the placeholder used to hang until the timeout.
    assertEqual(result.text, ENVELOPE, "the replacement answer must be picked up");
    assertEqual(result.responseIdentity, "turn-answer", "must rebind to the real turn");
    assert(seen.includes(ENVELOPE), "progress must follow the rebind");
  });

  await test("chatgpt does not rebind while its turn is still present", async () => {
    loadAdapters(["site_chatgpt.js"]);
    const {composer, send} = chatgptPage();
    send.onclick = () => composer.setText("");
    const adapter = globalThis.FancyGPTSites.chatgpt;
    const running = adapter.executeTurn("PROMPT-N", 8000, null, {});
    const turn = await replyAfterSend("turn-1", '{"type":"message","text":"gro');
    await new Promise(resolve => setTimeout(resolve, 200));
    turn.setText(ENVELOPE);
    const result = await running;
    assertEqual(result.responseIdentity, "turn-1", "a turn that is still there must keep its binding");
  });

  // -- stalling is inactivity, not elapsed time ------------------------------
  await test("a turn that is still generating is not killed by elapsed time", async () => {
    loadAdapters(["site_chatgpt.js"]);
    const {composer, send} = chatgptPage();
    send.onclick = () => composer.setText("");
    const stop = stopControl();
    const adapter = globalThis.FancyGPTSites.chatgpt;

    // A long reasoning turn: the site keeps saying it is working, and produces
    // no new text for longer than the idle limit would allow on its own.
    const running = adapter.executeTurn("PROMPT-O", 5000, null, {idleTimeoutMs: 2500});
    await replyAfterSend("turn-1", "Thinking");
    await new Promise(resolve => setTimeout(resolve, 600));
    // Still generating, so the turn must still be alive.
    let finished = false;
    running.then(() => { finished = true; }, () => { finished = true; });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert(finished === false, "a turn the site says is still working must not be killed");

    stop.remove();
    const turn = document.querySelectorAll("[data-turn-id]")[0];
    turn.setText(ENVELOPE);
    const result = await running;
    assertEqual(result.text, ENVELOPE, "it completes when the page actually finishes");
  });

  await test("a stalled turn reports how long it was inactive", async () => {
    loadAdapters(["site_chatgpt.js"]);
    const {composer, send} = chatgptPage();
    send.onclick = () => {
      composer.setText("");
      userTurn("turn-stalled-user", "PROMPT-P");
    };
    const adapter = globalThis.FancyGPTSites.chatgpt;
    // The prompt is genuinely accepted, but no assistant turn ever appears and
    // nothing claims to be generating. This isolates response inactivity from
    // submission acceptance.
    await rejects(
      adapter.executeTurn("PROMPT-P", 5000, null, {idleTimeoutMs: 2500}),
      /stalled|no activity/i,
      "a stall must be reported as inactivity, with its diagnostic",
    );
  });

  // -- fast replies must not be missed ---------------------------------------
  await test("chatgpt notices a reply that updates an existing turn", async () => {
    loadAdapters(["site_chatgpt.js"]);
    // A turn is already on screen when the prompt is submitted.
    const existing = assistantTurn("turn-existing", "an earlier answer");
    const {composer, send} = chatgptPage();
    send.onclick = () => composer.setText("");
    const adapter = globalThis.FancyGPTSites.chatgpt;

    const running = adapter.executeTurn("PROMPT-Q", 8000, null, {});
    // The page answers by updating that same turn rather than creating one.
    setTimeout(() => existing.setText(ENVELOPE), 60);

    const result = await running;
    // Treating "already in the baseline" as "not mine" skipped this forever.
    assertEqual(result.text, ENVELOPE, "an updated existing turn is still the reply");
    assertEqual(result.responseIdentity, "turn-existing", "bound to the turn that changed");
  });

  await test("chatgpt ignores an existing turn that never changes", async () => {
    loadAdapters(["site_chatgpt.js"]);
    assistantTurn("turn-old", "an earlier answer");
    const {composer, send} = chatgptPage();
    send.onclick = () => composer.setText("");
    const adapter = globalThis.FancyGPTSites.chatgpt;
    const running = adapter.executeTurn("PROMPT-R", 8000, null, {});
    await replyAfterSend("turn-new", ENVELOPE);
    const result = await running;
    // The untouched earlier answer must not be mistaken for this turn's reply.
    assertEqual(result.responseIdentity, "turn-new", "unchanged turns stay ignored");
  });

  await test("a generating indicator other than the stop control counts as active", async () => {
    loadAdapters(["site_chatgpt.js"]);
    const {composer, send} = chatgptPage();
    send.onclick = () => composer.setText("");
    const adapter = globalThis.FancyGPTSites.chatgpt;
    const running = adapter.executeTurn("PROMPT-S", 9000, null, {});
    await replyAfterSend("turn-1", ENVELOPE);
    // No stop control, but the page still says it is streaming.
    const streaming = new StubElement("div", {"data-is-streaming": "true"});
    document.body.append(streaming);

    let finished = false;
    running.then(() => { finished = true; }, () => { finished = true; });
    await new Promise(resolve => setTimeout(resolve, 900));
    assert(finished === false, "a streaming indicator must keep the turn open");

    streaming.remove();
    const result = await running;
    assertEqual(result.text, ENVELOPE, "it finishes once nothing claims to be working");
  });

  report();
}

main();
