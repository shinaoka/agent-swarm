# Continuing sessions (`#309`, `#330`, `#308`)

With `[session] enabled = ["superagent", "lead:<id>", …]` an agent keeps one history across its runs: the messages of a
run are stored (`session.json` in the agent's state directory, thinking stripped), the next run starts from them and
sends only what changed in its context (a line diff per section) plus the wake reason. A switch per agent: absent,
every run starts from a freshly built context.

## Compaction

Above a limit the older messages are summarised by one model call and only the last `keep_tokens` stay word for word;
the full text is kept in `sessions/compacted-*.json`, and the handoff is written from the summary at that moment.

```toml
[session]
compact_at_tokens = 250000   # default; the size of the session as the provider counted it
keep_tokens       = 20000    # default; at most half of compact_at_tokens

[session.agents."lead:koushi"]   # per agent: superagent or lead:<id>
compact_at_tokens = 100000
keep_tokens       = 20000
```

The size is the input (cached or not) and output that the provider reported for the **last call** of the session
(`sessionTokens`); a rough estimate of four characters per token is used only when there is no such call, and a call
from before the last compaction is ignored (a session is not compacted twice). The values are checked when the
configuration is read: whole numbers of at least 60,000 (the system prompt and the tools alone are about 35,000),
`keep_tokens` at most half of `compact_at_tokens`, no unknown keys. Without the block the defaults apply.

## Prompt cache

- `MEMORY.md` stays out of the moving prefix: a session keeps the text it started with in its system prompt and a changed
  line is sent once as `-` / `+` lines in the context of the next run; a compaction puts the current text into the
  system prompt. Agents without a session start from the current text as before.
- `[session] body_cache_key = ["lead:tensor4all-core", …]` sends the agent's session key as `prompt_cache_key` in the
  request body too, next to the provider's affinity headers (`#300`). Absent: nothing changes.
