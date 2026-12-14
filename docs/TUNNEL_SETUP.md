# Tunnel setup guide

FancyGPT supports local direct Chrome CDP and extension browser routes:

| Tunnel | Browser |
|---|---|
| \`chrome-cdp-local\` | Google Chrome via Playwright CDP (local) |
| `chrome-remote` | Chrome |
| `edge-remote` | Edge |
| `firefox-remote` | Firefox |

The requested model site is a separate CLI/MCP field and does not change the
tunnel ID.

## Remote extension

On the FancyGPT host:

```bash
./install.sh --preset remote-extension --browser edge
fancy-gpt bridge serve
```

The private bundle is written below
`~/.local/share/fancy-gpt/remote-<browser>/`. Move its `extension/` directory to
the browser workstation and keep `PAIRING.txt` private.

Forward the bridge from the browser workstation:

```bash
ssh -o ExitOnForwardFailure=yes -N -L 8765:127.0.0.1:8765 <fancy-gpt-host>
```

Load the unpacked extension, enter the endpoint and pair token, then verify the
browser route:

```bash
fancy-gpt tunnels explain edge-remote
```

Use the same tunnel with either supported site:

```bash
fancy-gpt ask "Who are you?" --tunnel edge-remote --site chatgpt
fancy-gpt ask "Who are you?" --tunnel edge-remote --site gemini
```

## Local Native Messaging

When browser and FancyGPT run on the same operating system:

```bash
./install.sh --preset local-extension --browser edge
fancy-gpt extension native-manifest --browser edge --extension-id <id>
```

Native Messaging is another transport for the same `edge-remote` browser route;
it does not create a second tunnel ID.

## Local authenticated Chrome (no extension)

Run Chrome as the same non-root OS user as FancyGPT. Use a dedicated profile,
not the regular default profile; authenticate manually in that profile before
enabling debugging. Close the profile before starting it again:

\`\`\`bash
mkdir -p -m 700 "$HOME/.local/share/fancy-gpt/chrome-profile"
google-chrome --user-data-dir="$HOME/.local/share/fancy-gpt/chrome-profile"
# After manual sign-in and closing the Chrome window:
google-chrome --user-data-dir="$HOME/.local/share/fancy-gpt/chrome-profile" --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1
\`\`\`

Install the optional Playwright Python dependency. No browser download is
required for CDP. Verify and use the explicit tunnel:

\`\`\`bash
fancy-gpt tunnels explain chrome-cdp-local
fancy-gpt ask "Reply with a short sentence." --tunnel chrome-cdp-local --site chatgpt
\`\`\`

When available this local tunnel has higher auto-selection priority than
extension routes. Disable it with \`FANCY_GPT_DISABLED_TUNNELS=chrome-cdp-local\`
if rollback is necessary. Site health and live turns are distinct: a reachable
CDP endpoint does not prove authentication or reply completion. The driver
injects the existing site adapters into a task-owned tab, reuses the same stream
decoder, and closes only its own tabs. Chrome must already be running; it is
not yet supervised by FancyGPT. Never expose CDP to a LAN or the internet.
Loopback does not isolate other users on a shared host; arrange OS-level access
isolation before unattended operation with sensitive profiles. Do not automate
login or bypass access challenges. Restarting a browser session may require
manual reauthentication.


### Native ChatGPT/Gemini response lifecycle

The local CDP driver binds a response to its accepted user turn. For the
measured native layouts, completion requires the corresponding assistant's
terminal action controls, no active generation, and a short final DOM read
consistency window. A quiet prefix or an unrelated request ending is not
completion. Network decoding remains subject to identity and integrity checks.

For these two native sites, `FANCY_GPT_BROWSER_TIMEOUT` bounds preparation
and confirmed submission. After acceptance it is an inactivity/observer
liveness budget, not an absolute duration limit. Positive generation
activity may continue beyond it. An explicit cancel still stops the turn;
a lost observer is reported as a failure, not a completed response, and
does not automatically click Stop. Other drivers retain their existing
deadline contracts. MCP client transport deadlines are separate from model
completion; durable pending-job recovery across client disconnects is not
provided by this change.
