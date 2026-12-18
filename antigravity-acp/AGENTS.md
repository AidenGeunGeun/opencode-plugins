# Antigravity ACP boundaries

- Put Google's terms first. Use only the installed, unmodified `agy acp` through ACP. Never patch,
  wrap or replace the CLI, handle its credentials, or call its private HTTP endpoints.
- Keep the local checkpoint mirror read-only. ACP does not report compaction; read only the
  conversation checkpoint needed to fold the matching OpenCode history.
- Never retry failed model requests, including quota errors. Veto OpenCode retries too. A prompt
  refused before acceptance while a permission answer is pending has not made a model request.
- Require default mode after every attach, including resume. Refuse native commands and route
  shell calls through OpenCode permissions. Fail the attach if the tool relay cannot start.
- Keep auxiliary requests and cancellation separate from the primary conversation. Check switches,
  interruption, revert, checkpoint mirroring and quota handling when updating the bridge.
