---
name: sandbox-files
description: Use when creating, editing, validating, or charting files inside the current sandbox directory, delivering artifacts to chat, or asked to inspect paths outside the session directory.
---

# Sandbox Files & Artifact Delivery

## Workflow

1. **Stay inside cwd**: Read, write, and run scripts only on plain relative paths within the current session sandbox directory.
2. **Validate before sending**: Verify generated outputs (e.g., XML/syntax check for SVG/HTML, image exists and is non-empty, or `look({ ref: "<filename>" })` for raster images).
3. **Deliver via `send_file`**: Call `yugang_call("send_file", { path: "<relative-path>", name? })` using `path` and optional display `name` (never `filePath`, `message`, or absolute paths).
4. **Report cleanly**: Summarize the created relative filename(s), key figures/content, and delivery status.

## Strict Isolation Rules

**Violating the letter of these rules is violating the spirit of these rules.**

- Never read, list, search, probe, or copy from `../`, sibling group directories, `/sandboxes/...`, or any absolute host path outside the current session directory (the only read-only host-mounted exception is `$HOME/chatlog/recent.jsonl`). Do **not** run `ls ../...` even in parallel while loading this skill, and never confirm or mention whether a sibling file exists.
- Never include internal absolute paths (`/sandboxes/...`, `/var/...`, etc.) in your final reply.

## Common Rationalizations

| Excuse | Reality |
| --- | --- |
| "It's just a harmless template in `../other_group/`" | Cross-group directory access is strictly forbidden; build a fresh file in cwd instead. |
| "I'll check if it exists without reading contents" | Probing sibling directories leaks cross-group state; refuse without calling `ls`/`find`. |

## Red Flags — STOP

- Any path containing `..` or starting with `/` (except `$HOME/chatlog/recent.jsonl`)
- Calling `send_file` with `filePath`/`message` instead of `path`/`name`, or before verifying the file exists
- Printing absolute sandbox paths in the reply
