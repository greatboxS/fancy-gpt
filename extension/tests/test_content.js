/* Exercise the content-script bridge that turns page-hook events into
 * per-turn completion evidence. The path filter is a correctness boundary:
 * telemetry ending must not finish a model response. */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "common", "content.js"), "utf8");

function harness() {
  const windowListeners = {};
  let messageHandler = null;
  let nextReport = null;
  const window = {
    __fancyGptPageHook: false,
    addEventListener(type, handler) { windowListeners[type] = handler; },
  };
  const browser = {
    runtime: {
      onMessage: {addListener(handler) { messageHandler = handler; }},
      sendMessage() { return Promise.resolve(); },
      connect() { throw new Error("tick port is not needed in this test"); },
      getURL(pathname) { return pathname; },
    },
  };
  const context = {
    browser,
    window,
    document: {},
    Promise,
    Date,
    Set,
    String,
    Boolean,
    Number,
    Object,
    Array,
    setTimeout,
    clearTimeout,
    FancyGPTSites: {},
  };
  context.globalThis = context;
  for (const site of ["chatgpt", "gemini", "glm"]) {
    context.FancyGPTSites[site] = {
      executeTurn(_prompt, _timeout, _progress, options) {
        return new Promise(resolve => setTimeout(() => {
          if (nextReport) {
            windowListeners.message({
              source: window,
              data: {source: "fancygpt-page-hook", ...nextReport},
            });
          }
          resolve({
            text: "",
            diagnostics: {
              finish: options.replyFinishSignal(),
              activity: options.networkActivityAt(),
            },
          });
        }, 0));
      },
    };
  }
  vm.runInNewContext(SOURCE, context, {filename: "content.js"});

  async function execute(site, report) {
    nextReport = report;
    return new Promise(resolve => {
      const accepted = messageHandler({
        type: "fancy_execute_turn",
        site,
        prompt: "prompt",
        timeoutMs: 1000,
        jobId: `job-${site}`,
      }, {}, resolve);
      assert.strictEqual(accepted, true, "the async adapter response remains open");
    });
  }
  return {execute};
}

async function main() {
  const {execute} = harness();

  const unrelated = await execute("chatgpt", {
    kind: "finished", path: "/backend-api/telemetry", sawDone: true,
  });
  assert.strictEqual(unrelated.diagnostics.finish, null,
    "an unrelated event stream cannot finish a ChatGPT turn");

  const noSentinel = await execute("chatgpt", {
    kind: "finished", path: "/backend-api/conversation", sawDone: false,
  });
  assert.strictEqual(noSentinel.diagnostics.finish, null,
    "a matching endpoint without its end sentinel is not completion evidence");

  const unrelatedActivity = await execute("chatgpt", {
    kind: "request-start", path: "/backend-api/telemetry",
  });
  assert.strictEqual(unrelatedActivity.diagnostics.activity, null,
    "unrelated telemetry cannot satisfy ChatGPT submission evidence");

  const matchingActivity = await execute("chatgpt", {
    kind: "request-start", path: "/backend-api/conversation",
  });
  assert.strictEqual(typeof matchingActivity.diagnostics.activity, "number",
    "the matching conversation request is visible to ChatGPT");

  const genericActivity = await execute("glm", {
    kind: "request-start", path: "/backend-api/telemetry",
  });
  assert.strictEqual(typeof genericActivity.diagnostics.activity, "number",
    "generic sites retain their broad activity signal");

  const chatgpt = await execute("chatgpt", {
    kind: "finished", path: "/backend-api/conversation", sawDone: true,
  });
  assert.strictEqual(chatgpt.diagnostics.finish.site, "chatgpt");
  assert.strictEqual(chatgpt.diagnostics.finish.sawDone, true);
  assert.strictEqual(chatgpt.diagnostics.finish.path, "/backend-api/conversation");

  const gemini = await execute("gemini", {
    kind: "finished", path: "/_/BardChatUi/data/StreamGenerate", sawDone: true,
  });
  assert.strictEqual(gemini.diagnostics.finish.site, "gemini");
  assert.strictEqual(gemini.diagnostics.finish.path, "/_/BardChatUi/data/StreamGenerate");

  const reset = await execute("chatgpt", {
    kind: "finished", path: "/backend-api/telemetry", sawDone: true,
  });
  assert.strictEqual(reset.diagnostics.finish, null,
    "completion evidence is reset before every browser turn");

  console.log("content completion bridge: 8 passed, 0 failed");
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
