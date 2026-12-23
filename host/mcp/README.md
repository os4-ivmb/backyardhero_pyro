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
| `planning_context` | Inventory totals, available receivers, cue slots and the show design guide |
| `inventory_search` | Finds items by name, type, duration, color, cost and stock |
| `inventory_details` | Shot timing, effects, shell pack contents and sections |
| `draft_submit` | Checks a complete show and queues it for review |
| `dmx_search` | Looks up local device types. An exact ID returns the channel map |
| `dmx_propose` | Prepares named modes from a matched manual or a complete user-supplied channel map |
| `shell_pack_propose` | Prepares a numbered pack or updates selected rows by printed number |
| `piece_propose` | Adds a piece or updates its whole 3D simulation and supported shot timing profile for review |
| `visual_schema` | Lists 3D styles, Quick Add shell tags and colors, timing rules, limits and an example timeline |
| `visual_preview` | Opens a temporary 3D preview without a save action |
| `visual_propose` | Queues up to 50 visual edits for review, grouped by inventory item |
| `change_status` | Checks an inventory review by `change_id` and returns saved record IDs |

The first three only read. `draft_submit` checks item stock, receiver cue ranges
and cue slots used twice, then returns either a list of errors or a review link.
It uses the same stock count as archiving a show, which leaves out aerial
shells.

## Pending decisions

When there are drafts to review, a robot appears beside the cloud icon.
Its badge counts one decision per show and one per pending inventory item.
A batch opens from a single link. Choose a link to review it in another
window while keeping your current work open. The count drops as you make
decisions. Temporary 3D previews and expired reviews are excluded.

The local app refreshes the lists as drafts arrive. Saving a proposal updates
the relevant inventory, DMX types, shot timings or show list. While a show
is loaded, the badge still updates and library changes wait until unload.
Open forms and cue placements keep your edits.

## Inventory review

Tool descriptions and input fields give the agent instructions at discovery.
The agent uses its own tools to read manuals and packaging and to watch
videos. BYH validates the submitted data and renders the simulation locally.
It cannot verify that the agent watched the footage.

For every new firework except fuse, find a video matching the manufacturer,
product code and variant or use the user's footage. Ask for a matching clip
if needed. Read `visual_schema` and match the observed colors, shot sequence,
gaps, movement and finishes. Flag uncertain observations for review.
For DMX use the channel documentation described below.

Open the returned `review_url` or look under **Inventory → Inventory changes
from your agent** on the same machine. Each link lasts 24 hours. Only the
review page offers Save or Decline. Preview-only links stay out of the list.
Inventory reviews are stored in the local SQLite database. The next proposal
clears expired reviews. Saving rechecks the original records and applies
the selected items together. Once saved, reopen a record in Inventory for
further editing.

- **DMX.** Search by manufacturer and model first. Use the supplied instruction
  manual or find one for the exact device revision and mode. If identification
  remains ambiguous, keep asking the user for the model, label or manual.
  A complete user-defined map (`source: "user"`) is an alternative. In that
  case omit manual references. For `source: "manual"`, cite the actual manual
  and page or table. Include one complete ordered list per mode, clarify
  missing channels and omit unknown resting values until review. Saving
  never assigns a light or sends a DMX command.
- **Shell packs.** Include `min_on_hand: 0` in searches to find empty packs.
  A pack definition starts at zero stock. Availability of a particular
  shell is unknown. Average clear launch-to-burst intervals from the matching
  video for `lift_delay`, excluding cuts and ambiguous overlaps. Include the
  sample count, range and uncertainty in `timing_notes`. Leave an unreliable
  estimate unknown. On new packs use a known fuse delay, including zero, or
  propose 5 seconds as a disclosed BYH assumption. Preserve existing timings
  during unrelated updates.

  Find a numbered Quick Add list first, then look for photos of the matching
  box that pair numbers with effects. Keep gaps and never assign numbers from
  playback order. Include the description, all identified colors and tags
  from `visual_schema.shell_labels`, evidence and a matching 3D visual per
  identified number. This example shows a partial submission with a missing
  lift estimate. The review remains blocked until that value is supplied.

```json
{
  "operation": "create",
  "name": "Night Garden",
  "pack_size": 12,
  "fuse_delay": 5,
  "timing_notes": "Assumed 5 s fuse delay. The demo cuts away before each burst.",
  "video": {"source": "Night Garden 12-pack demo"},
  "shells": [
    {
      "number": 4, "description": "Blue ring", "source": "Box, photo 2",
      "colors": ["#0000FF"], "effects": ["RING"],
      "simulation3d": {"version": 2, "timeline": [
        {"at": 0, "style": "ring", "colors": ["#0000FF"]}
      ]}
    }
  ]
}
```

- **Cakes and other pieces.** Use `piece_propose` with a video reference and a
  version 2 timeline. Each `at` is in seconds from the start of the piece.
  The video start time stays separate. For a YouTube demo, provide
  `video.youtube_id` and optionally `video.start_s`. BYH saves this link on
  new items only. For other footage use `video.source` as a review-only label.

```json
{
  "operation": "create",
  "type": "CAKE_200G",
  "name": "Example pair",
  "video": {"source": "User clip, example pair"},
  "simulation3d": {"version": 2, "timeline": [
    {"at": 0, "style": "peony", "colors": ["#0000FF"]},
    {"at": 1.5, "style": "willow", "colors": ["#FFD700"], "finish": "glitter"}
  ]}
}
```

New pieces start with zero stock. Cakes, fountains, compounds and generic
pieces get the same shot profile as the 3D editor, with each rendered event's
start, end and main color. The review shows the timing rows before saving.
Single shots, including comets and mines, use their own simulation without
a separate profile. For an update send `operation: "update"`, `id`, the
current `expected_revision`, video evidence and `simulation3d`. Replacing a
custom visual requires `replace_existing: true`. Replacing a saved profile
also requires `replace_profile: true`. The user reviews both in one operation.
If either record changes before approval, request a fresh review.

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

## Designing a show

Choose the `show_design` prompt in a client that supports MCP prompts, or
ask your agent to design a show. The `planning_context` tool returns the
same guide, including the choreography process and weighted scoring rubric.

The agent asks for any missing cue and receiver counts, theme preferences,
and target duration if you haven't supplied music. A budget is optional.
You can share a previous show or describe one you liked to give the agent
examples of your arrangements, themes and favorite items. The MCP has no
access to your saved shows.

Before submitting, the agent should show you the exact receivers, capacities
and groupings and wait for your confirmation. If the lineup changes, it
should ask again. This is an instruction to the agent. The server checks
stock and cue slots and cannot verify a conversation.

Look in the draft notes for the proposed receiver line from audience left
to right. For clusters, the guide uses the largest shell in each neighboring
pair to choose a Show Layout ring as a visual scale. It favors simultaneous
matching effects on opposite sides and mirrored movement for single effects.
The sketch leaves physical placement and site safety for independent review.
Set the address, audience and receiver markers in **Show Layout** after
creating the show.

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
The main window listens to `GET /api/agent/events` on loopback. This separate
event stream sends revision counters, with no draft contents or hardware
commands. The client compares snapshots on reconnect and batches changes
over 100 ms. The counters are shared by the API routes in the installed
app's single Next.js process.

For macOS Docker development and the dev container, open
`http://127.0.0.1:1777/` to see local reviews. Port 1776 remains available
to other devices. Docker forwards host-only port 1777 to the app over
loopback, preserving the distinction between local and LAN requests.

After editing the shared protocol, `showDesign.mjs` or the inventory tools, run
`node scripts/sync-inventory-tools.mjs` from `host/byh_app/backyardhero`.
The inventory tests compare the generated definitions with the host schemas.
