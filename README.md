# Desktop notifications

Windows system notifications for DeepSeek Harness sessions. Repository:
**https://github.com/nk-peppa/dsh-desktop-notify**

This release (`0.3.1`) targets DeepSeek Harness **0.3.x** (verified against
`0.3.0-rc.2`). The previous release for DSH `0.2.x` is tagged `v0.2.0`.

### DSH 0.3 compatibility

DSH 0.3 changed four surfaces this plugin touches; version `0.2.0` is not
updated for that release:

- Local Host routes now pass through DSH's route admission layer. The routes
  declare `auth: 'required'` (also the DSH 0.3 default) and keep the plugin's
  own loopback Host/Origin fence. The desktop bridge forwards page requests
  with its private session credential, so no anonymous route is needed.
- `tools.register(tool, { when })` was removed. The
  `desktop_notification_content` tool and its system-prompt section are now
  registered and disposed as the Plugins-page switch changes.
- The public Agent handle now exposes the Session identity directly as
  `exec.agent.id`. Per-session finish-notification text reads that field first
  and keeps the older `exec.agent.session.id` fallback.
- The Session status table is provided by the separate
  `@deepseek-ai/dsh-client-ui-session-status` client plugin. The browser half now
  injects `uiSession.sessionStatus` and declares that package in
  `dsh.client.inject`.

## Install on another computer

Requirements: Windows 10/11 and DeepSeek Harness Desktop (this bundle uses the
Host-side web server and the Web client; it does not support `dsh` in a terminal
only).

Two ways to install:

1. **From the GitHub spec** — in DeepSeek Harness open **Plugins → Add plugin**
   and enter `github:nk-peppa/dsh-desktop-notify`, then enable the bundle when it
   appears and restart the application.
2. **From a cloned directory** — clone the repository and add the directory:

   ```powershell
   git clone https://github.com/nk-peppa/dsh-desktop-notify.git
   ```

   Then in DeepSeek Harness choose **Plugins → Add plugin** and select that
   directory. Restart the application after it is installed.

After restarting, open **Plugins → Desktop notifications**. Below the description
you can turn on **使用模型编辑卡片内容 / Edit card content with the model** if you
want the model to write notification text (see below).

Updating a cloned install: `git pull` in the directory and restart DeepSeek
Harness. A local-directory install is a link, so the code is read from the
directory on every start; do not edit while the app is running.

---

Windows system notifications for DeepSeek Harness sessions. When something needs
you while the window is in the background, a toast pops up in the Windows
notification area, names the session, and offers the actions you need:

| Moment | Toast body | Buttons |
|---|---|---|
| The assistant stops a running reply | session name + "AI 回答已结束 / The assistant finished responding" | **查看 / View** |
| A tool call waits for approval | session name + the approval summary | **允许一次 / Allow once**, **查看 / View** |
| The agent asks you a question | session name + the question | both offered answers when one single-choice question offers exactly two options (otherwise none), plus **查看 / View** |
| The agent submits a plan for review | session name + "计划已就绪 / A plan is ready" | the plan's own approve label, **查看 / View** |

Clicking a button runs the same client-side operation the in-app UI uses: the
session is opened, the approval is answered with a one-shot grant, or the offered
answer is submitted. The toast's body always opens the conversation.

Notifications stay quiet while you are looking at the same conversation, and
duplicate notices for one session and moment are collapsed. An answer that
becomes obsolete (for example, the approval was already handled in the app)
removes its toast from the Action Center.

## Appearance and click behavior

Toasts are native Windows notifications attributed to **DeepSeek Harness** with
the application's own icon.

Only **查看 / View** brings the desktop window back to the foreground — it only
undoes minimization, so the window keeps its size, position and maximized state —
and switches to the conversation the toast belongs to. The answer buttons
(**允许一次 / Allow once**, **是 / 否**, a plan's approve label) resolve the
request in place without moving focus, so you can approve or answer and keep
working where you are. A click that arrives after a page reload still opens the
conversation for **查看**, and still answers a pending approval or question while
that request is waiting. Expired toasts are removed from the Action Center after
ten minutes, so no toast keeps dead buttons around.

The click is handled by a small GUI executable (`dsh-notify-ack.exe`) that the
plugin compiles once from `scripts/ack-helper.cs` into
`%LOCALAPPDATA%\dsh-desktop-notify` during setup, so clicking a toast never opens
a console window. When the .NET Framework compiler is unavailable the plugin
falls back to the packaged PowerShell click handler.

## Agent-edited notification content

Open **Plugins** in the sidebar and open the **Desktop notifications** bundle.
Below the bundle description the page shows one switch titled "使用模型编辑卡片内容
/ Edit card content with the model". While it is off the plugin always uses its
built-in localized text. While it is on, the model can read and rewrite the
notification text through the `desktop_notification_content` tool:

| Action | Meaning |
|---|---|
| `completion` | Write the 1-2 lines of **this session's** finish notification; the session's own agent calls it before ending a reply, so each conversation gets its own text instead of one shared template. |
| `get` | Return the switch state, stored overrides, default templates, and placeholders. |
| `set` | Replace the shared template overrides with the JSON string in `content`. |
| `reset` | Drop every override and return to the built-in text. |
| `preview` | Show one sample Windows toast using the shared templates (its button is inert). |

The tool is registered only while the switch is on, and a short system-prompt
section tells the model to call `completion` before finishing a reply. A finish
notification uses, in order: the session's agent-written lines (consumed once, up
to two hours old), the shared `completion` template, then the built-in text.
Other notification kinds always use the shared templates. Placeholders are
substituted in agent-written lines too.

The shared template document uses one entry per notification kind plus optional
button labels:

```json
{
  "completion": { "lines": ["{session}", "AI 回答已结束"] },
  "approval": { "lines": ["{session}", "需要审批：{summary}"] },
  "question": { "lines": ["{session}", "Agent 提问：{question}"] },
  "planReview": { "lines": ["{session}", "计划待确认"] },
  "buttons": { "view": "查看", "allowOnce": "允许一次" }
}
```

Placeholders: `{session}` session name, `{summary}` approval summary,
`{question}` question text, `{tool}` tool name, `{count}` question count. Each
kind accepts 1-3 lines of at most 200 characters; button labels are at most 20
characters. The question kind's answer buttons still use the agent-provided
option labels; only the `view` and `allowOnce` labels are editable. Turning the
switch off keeps the overrides on disk but stops applying them; clearing them is
`reset` (or the card's Reset button).

## How it works

The plugin has a Host half and a browser half, in one bundle:

- **Host half** (`index.js`): registers the per-user Windows toast identity
  (`DeepSeek.Harness.Notify`), the `dshnotify:` action protocol, seven loopback
  routes under `/dsh-desktop-notify` (`capabilities`, `diagnostics`, `notify`,
  `dismiss`, `acks`, `agent-content`, `completion-content`), and the
  `desktop_notification_content` tool. It shows toasts through Windows
  PowerShell 5.1 and collects button clicks written by the compiled click
  helper.
- **Browser half** (`client.js`): watches the Session status projection for
  "running stopped", "a pending approval appeared", and "a pending question
  appeared" transitions, renders the notification text from the built-in strings
  or the agent's templates, then asks the Host half for a toast and long-polls for
  its clicked action. It also renders the Plugins-page card with the content
  switch. Each page has its own token, so two open pages never consume each
  other's clicks.

Everything the plugin registers under `HKCU` (toast identity, notification
settings backup, action protocol) and its Action Center entries are removed when
the plugin unloads. Payload files live in `%LOCALAPPDATA%\dsh-desktop-notify`
and are cleaned on each start. The switch state and notification templates are
kept in `settings.json` there and deliberately survive unloads and restarts;
turning the plugin off stops applying them but does not delete them.

When the plugin is installed from a local directory (the development setup), the
Host half is a cached JavaScript module generation: restart DeepSeek Harness
after editing `index.js`, `client.js`, or the PowerShell helpers so the new code
is loaded. The compiled click helper in `%LOCALAPPDATA%` is rebuilt on the next
activation when `scripts/ack-helper.cs` is newer.

## Requirements and limitations

- **Windows only.** On other hosts the browser half reports itself unavailable
  and this plugin does nothing.
- **PowerShell 5.1 is required** (present on every supported Windows release);
  the plugin does not use `pwsh` or the Windows App SDK.
- The click helper is compiled with the .NET Framework compiler that ships with
  Windows. If that compiler is missing the PowerShell fallback handles clicks,
  which may show a console window for a moment.
- The window must be able to run the browser half: toasts are requested by the
  open Web GUI page. If no page is connected, no notification is produced.
- The toast identity, click protocol, and spool directory are shared per user.
  Run one DeepSeek Harness instance at a time for predictable click routing;
  starting a second instance reuses the same identity and clears the previous
  instance's Action Center entries during setup.
- Windows' own **focus assist / notification settings** can suppress the popup.
  A suppressed toast still lands in the notification center; action buttons
  there may be collapsed behind the notification's expand control.
- Button invocations arrive through the `dshnotify:` protocol. A click therefore
  works while the application is open; clicks after the app or plugin has been
  unloaded have no target.
- Approvals are deliberately one-shot: the toast only offers **Allow once**,
  never an always-allow grant.
- Agent-edited content only changes the toast text. The notification moments,
  which buttons exist, and what they do are fixed by the plugin; the agent cannot
  create arbitrary notifications or grant permissions through a template.

## Tests

The `tests/` directory holds two dependency-free Node test suites (Node 22+):

```powershell
node tests/host-test.mjs
node tests/client-test.mjs
```

`host-test.mjs` mounts the Host half against a fake Cordis context and a stub
`node:child_process`, then exercises the loopback routes, the page-token routing,
the template validation, the agent-authored completion content, and the
`desktop_notification_content` tool. `client-test.mjs` runs the browser half
against a fake Session store, DOM, and fetch carrier to exercise every
notification kind, click handling, and the switch/template fallbacks.
