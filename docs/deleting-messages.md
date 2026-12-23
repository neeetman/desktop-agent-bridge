# Deleting messages

The router keeps every message until it is deleted. `bridge_archive_messages` only hides finished messages from an inbox; it keeps their text. To delete messages, the owner uses the CLI or the delete button in a message's details in the console. Agents cannot delete messages over MCP.

```powershell
desktop-agent-bridge messages prune --older-than-days 30
desktop-agent-bridge messages prune --older-than-days 30 --thread codex:<threadId> --apply
desktop-agent-bridge messages delete <message-id> [<message-id> ...] --apply
```

- Without `--apply` the command only previews: it lists the IDs it would delete and why others are kept. The preview never includes message text.
- Only finished messages are deleted. Queued and in-flight messages, unknown native outcomes, messages a pending decision refers to, and messages in protected chats are always kept. A message that was delivered but never acknowledged is kept unless you add `--include-unacknowledged`.
- A message and its reply are deleted together, or both are kept.
- Before deleting, the router writes the removed records to `archive/desktop-bridge-messages-<time>.json` and checks the file. Only a hash of each idempotency key's content is kept, so a sender that retries a deleted `messageId` gets `MESSAGE_DELETED` instead of a second delivery.
- The daily maintenance run also removes `*.json.<uuid>.tmp` files more than an hour old. These are partial state copies left by a writer that was killed mid-write.
