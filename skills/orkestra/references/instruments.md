# Other instruments (Configure once row)

Read before routing a design part to Codex (Design Codex model row) or before using Claude Code (`claude -p`) or Google's CLI (`agy`/`gemini`) as a writer or reviewer.

| Setting | Default | Notes |
|---|---|---|
| Design Codex model (optional) | `${user_config.codex_model_design}` | Plugin option `codex_model_design`, for design parts (see Routing). Empty → `codex_model`. |
| Other instruments | — | Claude Code (`claude -p`) or Google's CLI (`agy` or `gemini`, model option: `${user_config.gemini_model}`; unproven as a reviewer) can write or review — recipes in `docs/instruments.md`. |
