# Backyard Hero MCP

Connect a local agent to the installed Backyard Hero desktop app to search
inventory, propose changes and design a show. The agent works out the music.
Backyard Hero checks the draft and lets you review it before saving.

## Connect on this computer

1. Open Backyard Hero and go to **Settings → AI agents**.
2. Turn on **Allow agents to connect (MCP)**. Access is off by default.
3. Copy the **Local MCP URL** into a client that supports Streamable HTTP, or
   choose **Claude Code** or **Codex** and copy its command. Run the command
   once in a terminal, then start a new agent session.
4. Keep Backyard Hero open and access enabled while using the connection.
   To check it, ask your agent to summarize your inventory by type.

The installed app includes everything needed for MCP. You do not need a
separate Node.js installation or a copy of the source code.

**Local MCP URL** — `http://127.0.0.1:1776/api/mcp`

**Claude Code**

```bash
claude mcp add --transport http --scope user backyard-hero http://127.0.0.1:1776/api/mcp
```

**Codex**

```bash
codex mcp add backyard-hero --url http://127.0.0.1:1776/api/mcp
```

### Claude Desktop

Run Backyard Hero from its permanent installation location. In **Settings →
AI agents**, expand **Claude Desktop setup** and choose **Copy JSON**.
In Claude Desktop, open **Settings → Developer → Edit Config**. Merge the
`backyard-hero` entry into your existing `mcpServers` object, or paste the
full JSON if your configuration is empty. Save and restart Claude Desktop.
This configuration starts the bundled stdio helper. If you move the app,
copy its configuration again.

## Tools

| Tool | What it does |
| --- | --- |
| `planning_context` | Inventory totals, available receivers and cue slots |
| `inventory_search` | Finds items by name, type, duration, color, cost and stock |
| `inventory_details` | Shot timing, effects, shell pack contents and sections |
| `draft_submit` | Checks a complete show and queues it for review |
| `dmx_search` | Looks up local device types. An exact ID returns the channel map |
| `dmx_propose` | Prepares a new device type or an update to named modes from a transcribed manual |
| `shell_pack_propose` | Prepares a numbered pack or updates selected rows by printed number |
| `visual_schema` | Lists supported styles, limits and an example BYH timeline |
| `visual_preview` | Opens a temporary 3D preview without a save action |
| `visual_propose` | Queues up to 50 visual edits for review, grouped by inventory item |
| `change_status` | Checks an inventory review by `change_id` and returns saved record IDs |

The first three only read. `draft_submit` checks item stock, receiver cue ranges
and cue slots used twice, then returns either a list of errors or a review link.
It uses the same stock count as archiving a show, which leaves out aerial
shells.

## Inventory review

The agent reads the manual, photos or video using its own tools. Send the
extracted values to BYH. The helper accepts structured descriptions and
BYH effect objects. It does not fetch files or analyze footage.

Open the returned `review_url` or look under **Inventory → Inventory changes
from your agent** on the same machine. Each link lasts 24 hours. Only the
review page offers Save or Decline. Preview-only links stay out of the list.
Inventory reviews are stored in the local SQLite database. The next proposal
clears expired reviews. Saving rechecks the original records and applies
the selected items together. Once saved, reopen a record in Inventory for
further editing.

- **DMX.** Search by manufacturer and model first. Include one complete
  channel list per named mode. Keep the manual page number and omit unknown
  resting values. Fill them in during review. Service ranges and conflicting
  entries need review. Saving never assigns a light or sends a DMX command.
- **Shell packs.** Include `min_on_hand: 0` in searches to find empty packs.
  A pack definition starts at zero stock. Availability of a particular
  shell is unknown. Use the printed number even if other labels are missing.
  For example, send this to `shell_pack_propose` and fill the missing
  required fields in BYH.

```json
{
  "operation": "create",
  "name": "Night Garden",
  "pack_size": 12,
  "shells": [
    {"number": 4, "description": "Blue ring", "source": "Box, photo 2"},
    {"number": 9, "description": "Red peony"}
  ]
}
```

- **Visuals.** Find missing previews with `inventory_search` and
  `missing_visual: true`. Use the returned `item_id` as `id`. Read
  `inventory_details` for section IDs and the optional `expected_revision`
  value from `revision`. Send the following example to `visual_propose`
  after substituting the actual pack ID.

```json
{
  "changes": [
    {"id": 42, "shell_number": 4, "description": "Blue ring"},
    {"id": 42, "shell_number": 9, "description": "Red peony"}
  ]
}
```

Use one change object directly for `visual_preview`. Supply `effect` in
place of `description` to import BYH JSON. You can also include an effect
as `simulation3d` on a shell when creating the pack. Set `replace_existing`
on the targeted change to propose replacing a custom visual. A section uses
`segment_id` and the optional `block_index` is zero-based within the
selection. Preview changes preserve stock and shot timing profiles.

## Show review

Open the link, or choose Review under Drafts from your agent on the Console.
Map any planned receivers, attach the song and create the show. The draft is
checked again at that point. Creating a show does not stage it or deduct stock.

Drafts are kept in `agent_drafts` in the data folder until you create a show
from them or discard them.

## Limits

- Drafts cannot include racks, fused lines, lights or single sections of a cake.
- The tools never return show authorization codes. Your agent may share
  inventory and receiver details with its model provider.
- MCP access is local to this computer. The server checks both the connection's
  peer address and the HTTP `Host` header for loopback. LAN clients cannot
  connect. The access switch applies to all local agents. Turn it off when
  you are finished.

## Development

The desktop app serves stateless Streamable HTTP at `POST /api/mcp` on the
existing app port. The HTTP route and the bundled stdio helper share the
protocol in `host/byh_app/backyardhero/src/util/agent/protocol.mjs`.
For macOS Docker development and the dev container, open
`http://127.0.0.1:1777/` to see local reviews. Port 1776 remains available
to other devices. Docker forwards host-only port 1777 to the app over
loopback, preserving the distinction between local and LAN requests.

After editing the shared protocol or the inventory tools, run
`node scripts/sync-inventory-tools.mjs` from `host/byh_app/backyardhero`.
The inventory tests compare the generated definitions with the host schemas.
