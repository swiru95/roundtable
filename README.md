# Roundtable

Lets the model you are chatting with (Claude in the Claude Code panel, Copilot chat, any MCP client) hand work to a
**subagent on a different model that you choose**: Claude Sonnet/Haiku, Gemini, or a local model.

**No API keys.** Claude and Gemini run through each vendor's own CLI, signed in with your subscription/account.
Roundtable never sees or stores a token.

```
 you ── Claude Code panel / Copilot chat ── MCP ──> roundtable server ──┬─> Claude   `claude -p`  (your Claude login)
                                                                        ├─> Gemini   `agy -p`     (your Google login)
                                                                        └─> local    llama.cpp / Ollama / vLLM (OpenAI-compatible)
 VS Code extension: sign-in check, model checkboxes, token usage, live agent list, MCP registration
```

Why: Claude Code subagents can only be Claude models; Roo/Kilo/Cline give per-mode models inside *their own* chat UI,
not from the session you are already in.

## Sign in, then tick: no model lists to write

1. **Sign in** once to each account: `claude auth login`, `agy login` (the extension's *Sign In / Check Logins* opens the terminal).
2. Roundtable **fetches the models** by itself (when you sign in, on start-up, and when the list is a day old):
   * Claude: the `opus` / `sonnet` / `haiku` aliases (always the newest) plus pinned ids such as `claude-fable-5-2`, taken from the model
     cache Claude Code keeps current. The newest of each family is marked *latest*; older ones are folded away.
   * Gemini: `agy models` (plus `default`, whatever Google picks).
   * Self-hosted servers: `GET /v1/models`.
3. **Tick the ones you use** in the sidebar (checkboxes), or *Choose Which Models Are On…*. Only ticked models are visible to
   the main model (`list_models`) or usable (`spawn_agent`). A signed-out account keeps its last list and shows a warning.

Names are `source:model`, for example `claude:opus`, `gemini:4-hydrogen-high`, `local:Thinker`.

## Which model for which task

Put the guidance in each model's `description` (`overrides`), because that is what the main model reads in `list_models`, and set a
default `effort` per model. `spawn_agent` takes `effort` to raise or lower it for one call. A starting point:

| Task | Model, effort |
|---|---|
| Client data, pentest findings, repos with credentials | a self-hosted model |
| Finding things, summaries, extraction, logs | Haiku, `low` |
| Implementation, tests, normal review | Sonnet, `medium` (the `default`) |
| Validating finished work, architecture, security | Opus, `medium` or `high` |
| Long multi-step implementation | Opus, `low`, higher only if the check fails |
| Second opinion on a risky change | another vendor |

Delegate bulk reading and independent pieces; keep one chain of dependent steps in one model. Each run's model, effort, mode,
status, duration and tokens are appended to `usage.jsonl`, so you can check these choices against your own work.

## Limits and context

**What the vendors report** (`limits` MCP tool; asked through each CLI's own login, no prompt sent, cached 5 minutes):

| Source | Asked with | Shows |
|---|---|---|
| Claude | `claude -p /usage` | % used of the 5-hour session and the week, with reset times |
| Gemini | `agy usage --json` | % left per model group, reset time |
| Copilot | the CLI's JSON-RPC `account.getQuota` (undocumented, may change) | requests used of your entitlement, reset date |
| self-hosted | `GET /v1/models` | no quota; context size per model (llama.cpp) |

**Your own ceilings**, in `models.json`, for all runs (`*`), one source, or one model:

```json
"limits": {
  "*":       { "runs_per_day": 100, "cost_usd_per_week": 40 },
  "claude":  { "min_remaining_percent": 10 },
  "copilot": { "runs_per_day": 10, "min_remaining_percent": 5 }
}
```

Keys: `runs_`, `tokens_` and `cost_usd_` followed by `per_day` or `per_week` (the last 7 days), and `min_remaining_percent`
(refuse when the vendor has less than this left). A run over a limit ends with status `refused` and says which limit.

* Counted from Roundtable's ledger plus runs in progress; your main chat is not counted. `tokens` is input + output + cache
  writes (cache reads are left out). `cost_usd` is Claude's API-equivalent price only.
* Tokens and cost are known when a run ends, so runs already going can take you past those two. A run that is cancelled
  or times out reports none: only `runs_` counts it.
* The installed VS Code extension has its own copy of the server: rebuild it, or agents started there ignore all limits.
* If a vendor cannot be asked, `min_remaining_percent` is not enforced for that run and the run says so.

**Per run**, as model fields (`overrides`, or a source's `defaults`): `maxBudgetUsd` (claude stops at this API-equivalent cost),
`maxRunTokens` and `maxToolChars` (openai: stop the loop; cut one tool result, useful with a small context),
`autoCompactWindow` (claude), `maxTokens` (openai, one reply), `timeoutMs` / `timeout`, `max_turns` (openai, per call).

## Token usage

Every subagent records its tokens (input, output, cached, thinking) and, for Claude, the API-equivalent price. The sidebar's
*Token usage* section and the status bar show today / 7 days / all time per model; the `usage` MCP tool returns the same.
It counts **subagents run through Roundtable only**: not your main chat and not your account-wide quota (the `limits` tool
shows what each vendor reports for that, see below). Note the fixed overhead per agent, measured on a one-line task: `claude` about 19k context tokens (mostly cached; it was 163k before the
`--tools` fix), `agy` about 19k, a local model under 1k. Local models are cheapest for small jobs.

## Providers

| `provider` | Runs | Auth |
|---|---|---|
| `claude-cli` | `claude -p --model <alias or id>` | `claude auth login` |
| `agy` | `agy -p` ([Antigravity CLI](https://antigravity.google/docs/getting-started?tab=cli)) | `agy login` once (browser; Google SSO) |
| `copilot-cli` | `copilot --model <id>`, task on stdin ([GitHub Copilot CLI](https://docs.github.com/en/copilot/concepts/agents/about-copilot-cli): `brew install --cask copilot-cli`) | `copilot login`, or your `gh auth login` |
| `openai` | any OpenAI-compatible `/chat/completions`, with Roundtable's own tool loop | none for localhost; for a LAN server that demands a key: `apiKeyCommand` (stdout is the key, cached in memory), `apiKeyFile` or `apiKeyEnv` |

**Gemini note:** since 2026-06-18 Google serves personal and AI Pro/Ultra accounts through Antigravity CLI (`agy`), not Gemini CLI.
Install: `curl -fsSL https://antigravity.google/cli/install.sh | bash`, then `agy login`.

**One server, one model at a time (`group`).** llama.cpp in router mode with `--models-max 1` (a local GPU box, say) unloads the old model
when another is requested, killing its in-flight generation. Sources/models that share a `group` are queued: agents on the same
model run together, different models take turns, FIFO. Transient 5xx/503 and connection resets (the load window) are retried.
This is per Roundtable server process; it cannot see other clients of the same server (other tools, a second Claude session).

## MCP tools

| Tool | What |
|---|---|
| `list_models` | the models you ticked, which are ready, which is default (`refresh:true` re-fetches) |
| `usage` | tokens per model: today / 7 days / all time |
| `limits` | vendor quota left, your limits used, per-run caps (`refresh:true` skips the cache) |
| `spawn_agent` | `{model?, task, cwd?, mode?, effort?, max_turns?, background?}` → final report. Parallel: several calls with `background:true`, then `agent_result {id, wait:true}` |
| `agent_result`, `list_agents`, `cancel_agent` | follow up |

Say it in plain words: *"review this diff with gemini, and summarise the module with local-coder, in parallel"*.

## Install

```sh
ln -s "$PWD" ~/.vscode/extensions/swiru.roundtable-0.2.0     # then reload VS Code. No npm install; node >= 20
```
In VS Code: **Roundtable: Sign In / Check Logins**, tick models in the Roundtable sidebar, **Roundtable: Register MCP Server with Claude Code**,
then start a new Claude Code session. VS Code chat finds the server by itself (MCP view).
Without the extension: `claude mcp add --scope user roundtable -- node /path/to/server/mcp-server.js`
and write `~/.config/roundtable/models.json` by hand (`models.example.json`).

## Config: `~/.config/roundtable/models.json`

Re-read on every call. The extension keeps `models.json.bak-YYYYMMDD-HHMMSS` (local time) before a write, at most one per 10 minutes, newest 10.
See `models.example.json`. Keys: `default`, `allowedRoots`, `maxConcurrent`, `sources` (what to fetch from; `defaults` are applied to every model of the
source; `include`/`exclude` filter what it lists, e.g. to hide the HuggingFace presets of a router server), `enabled` (ticked models), `overrides` (per-model tweaks such as `description`, `timeoutMs`, `maxTokens`), `models` (hand-written
entries, which win over discovered ones of the same name). Model fields: `provider`, `model`, `description` (shown to the main model),
`allowExec`, `effort` (`low` to `max`: the model's default; passed to claude, agy and copilot, ignored for `openai` and for Gemini ids that already end in an effort), `cacheTtl` (claude prompt cache, default `5m`: `claude -p` would otherwise write the dearer 1-hour cache on a subscription), `autoCompactWindow` (claude, e.g. `100000` for Haiku, which costs more above 100k tokens), `timeoutMs` (claude, default 15 min; openai), `timeout`/`sandbox` (agy), `command` (binary path), `group`, `denyPaths`, and for `openai`: `baseUrl`, `caFile`, `insecureTls`, `maxTokens`,
`timeoutMs`, `retries`, `retryDelayMs`, `extraBody`, and the key options above.

## Safety: read this

* **Subagents cannot spawn subagents.** The `claude` child gets `--tools` with exactly the tools its mode needs, so in read mode
  Bash and Agent do not exist (checked live: an older `--allowedTools`-only version let a "read-only" child run Bash and spawn an agent).
  `claude` children also run with an empty strict MCP config, no slash commands and no session file.
* Modes: `read` (default) → `edit` → `exec`. `exec` needs `allowExec: true` on the model and is **not a sandbox**.
* **What is enforced where:**

  | | read mode | secrets | writes | confined to cwd |
  |---|---|---|---|---|
  | `openai` (our tool loop) | no write tools exist | refused by name **and after following symlinks** | refused: secrets, `.git/`, `.claude/`, `.vscode/`, `.mcp.json`, `.envrc`, Roundtable's own files | yes, symlinks resolved |
  | `claude-cli` | `--tools Read,Grep,Glob` | deny rules generated from the same list | same list as deny rules (edit mode) | yes: `--restricted` plus `--permission-mode dontAsk` (read) / `acceptEdits` (edit), symlinks resolved (checked live); not in `exec` |
  | `agy` | `--mode plan`; anything needing approval is soft-denied headless | **none**: agy's tools are not ours | not enforced | agy's own workspace rules |

  `copilot-cli`: the tool set is fixed with `--available-tools` (read: `view`, `glob`), with read and write deny rules from
  the same secret list. `grep` is left out on purpose: in a live check it searched files the deny rules block. `exec` mode
  adds a shell, which those rules do not cover. An existing `models.json` needs
  `"copilot": { "provider": "copilot-cli" }` added under `sources`.

  `claude` children run with `--restricted`: your and the project's Claude settings, hooks included, are not applied to them,
  and no `CLAUDE.md` is loaded, not even the one in the working directory. Put the project rules they must follow in the task.

  `agy` is the weak spot: its read mode is the vendor's plan mode, not a hard guarantee. Keep it away from repos with credentials
  (`denyPaths`, below), or add `"sandbox": true` to its model.
* **`privatePaths`** (top level): folders that only models marked `private: true` (set it on your self-hosted source's `defaults`)
  may work in. Every other model is refused a `cwd` inside or above one, and `claude` children also get deny rules for them.
  For `agy` and `copilot` only the `cwd` is checked, and `agy`'s own file tools may still open a private file by its full path.
  What a private agent *reports* still goes back to whoever called it, so ask it for a redacted summary.
* **`denyPaths`** (on a source or a model): the agent's `cwd` may not be inside **or above** any listed path. This is how you keep a hosted
  model out of `~/Projects/internal` while still allowing the rest of `~/Projects`: pointing it at `~/Projects` is refused until you narrow `cwd`.
* `cwd` must be inside the workspace (server start dir / `ROUNDTABLE_CWD`) or in `allowedRoots`.
* **A hosted model receives whatever its tools read** (Gemini, Claude). Use a local model for repos with real credentials or client data.
* `edit` mode bypasses your main client's per-edit prompts: approval happens once, at `spawn_agent`. Review `files_changed`: for `claude`
  and `agy` it is computed from the git working tree before/after, so it needs `cwd` to be a git repository (otherwise a note says so).
* Config and state are owner-only (0600/0700) and written atomically. At most `maxConcurrent` (default 4) agents run at once; the rest queue.
* Pressing Esc in the client cancels the agent and kills its child process; closing the session does the same. A record whose server
  died shows as `lost`. Agent records are pruned after 30 days; token totals live in an append-only ledger and are unaffected.
* Using these CLIs under a subscription is the vendors' intended use; subscription usage limits apply, and parallel agents burn them faster.

## Tests

`npm test`: protocol, tool loop vs a mock OpenAI server, sandbox/path policy, `agy` flags and login handling (fake `agy`), the model queue
(mutation-checked), retries, key command, discovery, enable/disable, usage ledger, extension wiring against a stub of the VS Code API, and
the review regressions (hard tool set, EPIPE, cancellation, lost agents, git-based `files_changed`, `denyPaths`, `maxConcurrent`). Each regression
test was run against the old code first and failed. Verified live against the real `claude`, `agy` and a local llama.cpp router, including killing the server
mid-run. **Not verified:** how VS Code actually renders the sidebar and checkboxes.
