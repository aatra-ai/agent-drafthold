---
name: agent-drafthold
description: How to work with tool calls held by an agent-drafthold approval gate (drafts). Use when a tool call returns a draft id, "pending_approval", a task that is "working", or mentions approval.
---

# Working with drafts from agent-drafthold

Some of your tool calls go through an approval gate. When the gate holds a call, the call is **NOT executed**. Instead the gate returns a **draft**: an id such as `d_7Hq2Lx9...`, a link where a person reviews it, and `retry_allowed: false`.

## When a call returns a draft

1. Tell the user that the action is waiting for approval. Give the draft id and the link.
2. **Do not retry the call**, and do not try the same action another way. Retrying cannot make it run sooner; it only creates confusion.
3. Carry on with work that does not depend on the result, or stop and say what you are waiting for.

## Checking a draft

- `gate_draft_status {"draft_id": "..."}`: the current status, any reviewer comments, and the upstream result once it ran.
- `gate_draft_wait {"draft_id": "...", "max_seconds": 30}`: waits for the status to change, for at most `max_seconds` (up to 50).
- `gate_list_my_drafts`: your recent drafts.
- A client with MCP Tasks sees the draft as a task instead; poll it as usual. It completes with the result, or with an error saying it did not run.

## What the statuses mean

- `pending`: waiting for a person. Not executed.
- `changes_requested`: a reviewer asked for changes. Read the comment, then call `gate_revise_draft {"draft_id": "...", "args": {...}, "reply": "..."}` with corrected arguments. It still needs approval.
- `approved`: approved, not run yet; it will run shortly. Do not retry.
- `executing`: running now; it may already have taken effect. Do not retry.
- `approval_lapsed`, `blocked_tool_changed`: approved earlier, but it needs a new approval (it waited too long, or the tool changed). Not executed. Do not retry; a reviewer will look again.
- `succeeded`: it ran; the result is in the status reply.
- `rejected`, `expired`, `withdrawn`: it did not run and will not. Ask the user before trying a different action.
- `failed`: it was sent and the upstream refused it. Do not retry it unchanged.
- `unknown`: it may have run. A person will check and reconcile it. Do not retry.
- `reconciled_succeeded`: a person or a check confirmed it ran.
- `reconciled_failed`: a person confirmed it did not take effect.
- `abandoned`: it may have run, and nobody is tracking it any more. Do not retry; tell the user.

## Withdrawing

If the user no longer wants an action that is still pending, call `gate_withdraw_draft {"draft_id": "...", "reason": "..."}`. You cannot approve, reject or edit a draft yourself; only a reviewer can.

## System prompt snippet

> Some tools are protected by an approval gate. If a tool reply contains a draft id, the action was NOT executed: tell the user it is waiting for approval, give the id and link, and do not retry. Check progress with gate_draft_status or gate_draft_wait, and answer requested changes with gate_revise_draft.
