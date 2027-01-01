# fx hook payloads

These files are **not captured from a live fx hook**. Stable fx 0.0.21 does not run command hooks: `fx doctor config` ignores `~/.fx/hooks.json`, including a file that is not JSON.

The envelope is the stdin `src/hooks/protocol.zig` builds on tag `v0.0.21` and on `main`: `session_id`, `transcript_path`, `cwd`, `permission_mode`, `hook_event_name`, `fx_surface`, optional `fx_turn_id`, and for PreToolUse `tool_name`, `tool_input`, `tool_use_id`.

Tool inputs come from the fx tool sources on `main`:

- `write_file`: `path`, `content` (`src/tools/filesystem/write_file.zig`)
- `edit_file`: `path`, `old_string`, `new_string` (`src/tools/filesystem/edit_file.zig`). A relative `path` is resolved against `cwd`.
- `shell`: the protocol unit test sends `tool_name` `shell` and `tool_input.command`

A live capture on the fx dev channel is still unverified.
