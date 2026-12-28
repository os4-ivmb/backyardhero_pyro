# Backyard Hero MCP

Connect a local agent to the installed Backyard Hero desktop app to search
inventory, study saved shows, propose changes and design a show. The agent works out the music.
Backyard Hero checks the draft and lets you review it before saving.

## Connect on this computer

1. Open **Settings → AI agents** on the computer running Backyard Hero.
   For Docker or a source checkout, see [Local development](#local-development) below.
2. Turn on **Allow agents to connect (MCP)**. Access starts off and
   **Require authentication** starts on. If you used an older version, pair
   your agents again or explicitly choose keyless access.
3. Select **Connect an agent**, choose your client, name the connection and
   review its permissions. All of them are on by default: inventory and
   receiver reads, saved shows, and show, inventory and DMX proposals.
   Proposals require inventory access. You still decide which changes to save.
4. Click **Connect** and keep BYH open.
   - **Codex on Windows** — BYH adds the local server to your Codex settings.
     Quit and reopen Codex. You can leave authentication on and skip PowerShell.
   - **Codex on other platforms** — BYH uses the Codex CLI if available.
     You can also finish in the desktop app using the fields in the dialog.
   - **Claude Code** — BYH uses the CLI. If it’s missing, the dialog offers
     installation instructions or a switch to Claude Desktop.
   - **Claude Desktop** — BYH adds the local server to Claude Desktop’s
     settings file. Quit Claude Desktop fully and reopen it.
   - **Gemini (Antigravity)** — BYH adds the local server to
     `.gemini/config/mcp_config.json` in your home folder. The Antigravity app,
     IDE and CLI share that file. Quit Antigravity and reopen it. The Gemini
     chat app can’t use local servers. If you still use Gemini CLI, run
     `gemini mcp add --scope user` with the values under **Manual setup**.
5. Open a new agent session or chat. Ask the agent to
   summarize inventory or list saved shows. The dialog confirms the first
   authenticated request. You can close it and check last use later.

For **Other MCP client**, use Streamable HTTP and the URL and key shown in
the dialog. Configure the key as a bearer token. The desktop URL is
`http://127.0.0.1:1776/api/mcp`. The key appears once. Never put it in a
prompt, URL, shell history or shared configuration. Clients send credentials
automatically on each request.

**Manage → Set up again** repeats setup for an unused connection or any
paired Windows desktop connection. On Windows, use it for connections made with 0.43.3 or earlier. Their
helper closed as soon as an agent started it. Version 0.43.4 set up Claude
Desktop with an extension. Remove that one in Claude Desktop under
**Settings → Desktop app → Extensions**, then use **Set up again**.

### Codex on Windows

Use the Windows-native agent on the same computer as BYH. If PowerShell
previously said it couldn't find `codex`, use **Manage → Set up again** in
BYH. This keeps the existing key and permissions. After restarting Codex,
try “Use Backyard Hero to list my inventory” in a new chat if you granted
inventory access. The first authenticated request confirms the connection.

If automatic setup fails, open **Settings → Plugins** in Codex. Click **+**
and choose **Add MCP server**. If this Backyard Hero server is already listed,
open its settings and check the fields against the values in BYH.

| Codex field | What to enter |
| --- | --- |
| Name | Copy the server name from BYH, including the suffix. |
| Type | Select **STDIO**. |
| Command to launch | Copy the path to BYH’s bundled `python.exe` from the setup dialog. |
| Arguments | Paste all four arguments in order, one per row, starting with `-ISB`. |
| Environment variables | Leave blank. The launcher sets Node mode itself. |
| Environment variable passthrough | Leave blank. |
| Working directory | Leave blank. |

Click **Save**. Keep BYH open, restart Codex and start a new chat.

BYH uses the [Codex user configuration](https://developers.openai.com/codex/mcp/)
at `%USERPROFILE%\.codex\config.toml`, or `config.toml` in `CODEX_HOME` if set.
The entry includes the helper paths and connection ID. The key stays encrypted
in BYH. Setup preserves other settings and leaves conflicting entries unchanged.
A WSL agent has its own environment and may use a different file.

#### If BYH opens unexpectedly on Windows

Fully quit Codex, then choose **Quit** from the BYH tray icon. If the
unexpected launches stop, disable the affected `backyard-hero-…` server in
Codex until you update BYH. Pausing a connection in BYH blocks requests.
The client can still start its configured command.

After updating, use **Settings → AI agents → Manage → Set up again** and
restart Codex. This keeps your key and permissions and upgrades an unchanged
BYH entry that launched `Backyard Hero.exe` directly. For a customized
entry, check the manual settings above. Re-enable the server in Codex when
its command points to the bundled launcher.

#### Workaround for version 0.43.3

If your copy of BYH still asks you to run `codex` in PowerShell, you can use
the local HTTP connection. Keep **Require authentication** on.

1. In BYH choose **Connect an agent → Other MCP client**. Give it a distinct
   name, choose permissions and click **Connect**. Leave the key visible.
2. Open the Windows Start menu and search for **Edit environment variables
   for your account**. Under **User variables**, choose **New**. Set the
   name to `BYH_MCP_TOKEN` and paste the BYH access key into the value.
   Save and fully quit and reopen Codex.
3. In Codex open **Settings → Plugins**, click **+** and choose **Add MCP
   server**. Enter `backyard-hero` for **Name**, select **Streamable HTTP**
   for **Type** and paste the URL from BYH, normally
   `http://127.0.0.1:1776/api/mcp`. For the bearer token environment variable,
   enter the name `BYH_MCP_TOKEN`. Click **Save** and restart Codex.

Other applications running under your Windows account can read user
environment variables. When you switch to the built-in setup, revoke the
manual connection, remove its Codex server and delete that variable.

### Manage access

**Manage** lets you edit a name or permissions, pause, resume, replace a key
or revoke a connection. Changes apply to new requests immediately. Reconnect
to refresh a cached tool list. After replacing a manual key, update it in
the client. After revoking a connection, remove the old server entry in the
client. BYH does this for Claude Desktop and Antigravity. Turning off the master switch blocks all requests and retains the keys.

With **Require authentication** off, expand **Connect without a key** for
the URL, CLI commands or JSON for Claude Desktop and Antigravity. Any local process can omit
credentials and use every MCP tool, including when a named connection is
paused or revoked. Clients that send keys must still use valid keys and
retain their assigned permissions. Re-enable authentication to block
anonymous requests. Neither setting enables remote access or adds approval
or hardware tools.

### Local development

- **start-dev.sh, Docker Compose and dev containers** — open
  [the host-only UI](http://127.0.0.1:1777/) and go to **Settings → AI agents**.
  Port 1776 still serves the rest of the app on the LAN. Use
  `http://127.0.0.1:1777/api/mcp` for MCP and the same port for review links.
  Use an image built with the loopback relay.
- **Standalone Next.js** — use the local app port on 127.0.0.1. The server
  needs writable `BYH_CONFIG_DIR` and `BYH_DATA_DIR` directories as usual.
- Opening agent settings locally creates `agent-manager.key` in the host
  config directory. For the Docker launchers run
  `docker exec firework-system cat /config/agent-manager.key` on the host.
  Inside a dev container use `cat /config/agent-manager.key`. Paste the
  result into **Host management key**. An explicit `BYH_MCP_ADMIN_TOKEN`
  overrides the file. The page forgets the key on reload. This key only
  unlocks settings. Never give it to an agent.
- Choose your client in the wizard and use the manual instructions.
  For Codex and Claude Code, set `BYH_MCP_TOKEN` in the client's environment
  using the **agent** key. For a source checkout, Claude Desktop can launch
  `host/mcp/byh-mcp.mjs` with Node.js 20 or newer. Substitute the actual path
  in the JSON. The helper accepts `BYH_URL` (loopback origin only) and
  `BYH_MCP_TOKEN`. Omit the latter for explicit keyless use.
- To rotate the file-based management key, remove `agent-manager.key` and
  reopen Settings. This leaves existing agent grants intact.

## Tools

| Tool | What it does |
| --- | --- |
| `planning_context` | Inventory totals, available receivers, cue slots, DMX fixture presence and the show design guide |
| `inventory_search` | Finds items by name, type, duration, color, cost and stock |
| `inventory_details` | Shot timing, effects, shell pack contents and sections |
| `show_search` | Finds saved and archived shows by name, newest first |
| `show_details` | Summarizes receivers, pacing and recurring items, with a page of display cues |
| `draft_submit` | Checks a complete show and queues it for review |
| `show_edit_context` | Lists a saved show's cues, free outputs, racks, fuse lines and available fuses, ready for editing |
| `show_edit_propose` | Changes a saved show in place, for review: swap receivers, replace items, move or edit cues in bulk, and build, load and fuse racks |
| `dmx_search` | Looks up local device types. An exact ID returns the channel map |
| `dmx_propose` | Prepares named modes from a matched manual or a complete user-supplied channel map, and sets how each part looks in the 3D preview |
| `shell_pack_propose` | Prepares a numbered pack or updates selected rows by printed number |
| `piece_propose` | Adds a piece or updates its whole 3D simulation and supported shot timing profile for review |
| `stock_propose` | Adds an order to existing stock, or corrects a count or unit cost, for review |
| `visual_schema` | Lists 3D styles, Quick Add shell tags and colors, timing rules, limits and an example timeline |
| `visual_preview` | Opens a temporary 3D preview without a save action |
| `visual_propose` | Queues up to 50 visual edits for review, grouped by inventory item |
| `change_status` | Checks an inventory review by `change_id` and returns saved record IDs |

The first five only read. `draft_submit` checks item stock, receiver cue ranges
and cue slots used twice, then returns either a list of errors or a review link.
It uses the same stock count as archiving a show, which leaves out aerial
shells.

`show_edit_propose` takes a list of steps, such as "replace this shell with that
one" or "move these cues 2.5 seconds later", and checks the result for cue and
receiver conflicts. The review lists every cue and rack that would change.
Nothing is saved until you choose **Save show**. An open Editor then loads the
new version. **Undo** on the same page restores the show and its racks as long
as nothing else has changed it and the review link hasn't expired. Unload a show
before saving or undoing edits. Connections made before this tool existed need
**Propose changes to saved shows** turned on in Settings.

## Pending decisions

When there are drafts to review, a robot appears beside the cloud icon.
Its badge counts one decision per show and one per pending inventory item.
Click it for a list of everything that is waiting. Select proposals across
any number of reviews and approve or decline them together, or use
**Approve all** and **Decline all**. **Review** opens the full comparison in
another window while keeping your current work open. The count drops as you
make decisions. Temporary 3D previews and expired reviews are excluded.

Approving from the list saves each proposal on its own. One that is outdated
or needs changes stays in the list and doesn't hold up the rest. When several
proposals change the same item, light or show, none of them is approved until you
select just one. New show drafts can be declined here, but creating the show
takes its own review.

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
product code and variant or use the user's footage. If you cannot download a
YouTube demo or analyze it locally, play it in a browser and evaluate the
footage there. Ask for a matching clip if you still cannot review the demo.
Read `visual_schema` and match the observed colors, shot sequence,
gaps, movement and finishes. Flag uncertain observations for review.
For DMX use the channel documentation described below.

Open the returned `review_url` or look under **Inventory → Inventory changes
from your agent** on the same machine. Each link lasts 24 hours. Only the
review page and the pending list can save or decline. No MCP tool can.
Preview-only links stay out of the list.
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

  `preview_parts` says how a mode looks in the 3D preview. Each part has a
  name, a `pattern` (`wash`, `spot`, `beam` or `glow`), a beam `angle`, the
  color or level group that lights it and the groups that pan and tilt it.
  Name groups by ID or exact name. BYH works the parts out from the groups if
  nobody sets them, and `dmx_search` marks those `preview_automatic`. To change
  only the preview of a saved light, send its `id`, the mode `name` and
  `preview_parts` without `channels`. Send `groups` the same way to correct
  travel limits. Position, mounting and pan and tilt zero belong to each
  light in a show, so the user sets them in the show editor.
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

- **Counts and costs.** Give your agent an invoice or order confirmation and
  ask it to add the order. It matches each product to an item in inventory
  and sends the ordered quantity to `stock_propose`, even if fewer shipped.
  BYH counts individual items, including every shell, and works out the rest.

  | Packing | Meaning | Items per case |
  | --- | --- | --- |
  | 1/4 | 1 case of 4 items | 4 |
  | 4/24 | 1 case of 4 boxes with 24 items each, typical for shells | 96 |
  | 4/1 | Some suppliers' notation for a case of 4 ordinary cakes | 4 |
  | 3/1 on a compound cake | One item built from 3 sections | Not a case. Count 1 |

  The agent should search for a missing case quantity, then ask you if it
  still can't tell. The new unit cost is
  `(on hand × saved cost + new items × new cost) / all items`, rounded to the
  cent. Items with no saved cost take the cost from the order. Items with no
  price on the order keep their saved cost. Shipping and tax are left out
  unless you ask for them.

  Products that aren't in inventory need `piece_propose` or
  `shell_pack_propose` first. Once you save those, the agent can add their
  stock. Update fuse in BYH yourself. The review lists the whole order in one
  table. Lines with a warning start unselected. Use `operation: "set"` to correct a count or cost directly.

```json
{
  "document": "Example supplier, order 1042",
  "changes": [
    {"id": 50, "operation": "receive", "quantity_ordered": 1, "ordered_as": "case",
     "pieces_each": 96, "packing": "4/24", "packing_source": "Order confirmation", "price": 240},
    {"id": 88, "operation": "receive", "quantity_ordered": 2, "ordered_as": "piece",
     "packing": "3/1", "price": 210}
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

## Designing a show

Choose the `show_design` prompt in a client that supports MCP prompts, or
ask your agent to design a show. The `planning_context` tool returns the
same guide, including the choreography process and weighted scoring rubric.

The agent asks for any missing cue and receiver counts, theme preferences,
and target duration if you haven't supplied music. A budget is optional.
The agent can study your saved shows for recurring arrangements, themes
and favorite items. Name a show you like or ask for a fresh start to skip
this step. The agent should explain which shows inspired its choices.

DMX is off by default for each new design. If an enabled receiver has
configured fixtures, `planning_context` reports `has_dmx_fixtures: true`.
The agent may ask whether to include lighting. It should leave DMX out
unless you explicitly opt in for this show, even if earlier shows used
lights. With your agreement, it can include lighting ideas in the review
notes for manual setup in the editor. Drafts cannot add DMX devices or looks.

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

### Drawing on previous shows

Try asking “Compare the openings and finales of my last two summer shows.
Which effects did I tend to pair across the field?”

- `show_search` returns 10 saved shows by default. Pass `query` to match
  part of the name or `archived` to filter by archive status. Both active
  and archived shows are included by default. Pending drafts are separate.
- Pass a returned `show_id` to `show_details`. Each page includes 30 cues
  by default. Both tools take `limit` and `offset`. Use `next_offset` to
  continue or set the cue offset to `max(0, cue_count - limit)` for the finale.
- Whole-show summaries count display cues, excluding light and control
  events. `cue_starts_by_tenth` counts starts in ten equal time intervals.
  Manual sequences use step order and omit the timing chart.
- `receivers` lists the receivers used by cues. When the saved audience
  and receiver pins establish a view, `audience_x` ranges from −1 on the
  left to +1 on the right. An unknown position is null.
- `frequent_items` ranks up to 12 inventory IDs by the number of distinct
  cues that feature each one. Copies in a single cue count once. Composite
  cues show up to 12 linked parts and their full `part_count`. Names and
  effects in inventory can change over time. Use `inventory_details` for
  current effects and verify availability before using an item again.

## Show review

Open the link, or choose Review under Drafts from your agent on the Console.
Map any planned receivers, attach the song and create the show. The draft is
checked again at that point. Creating a show does not stage it or deduct stock.

Drafts are kept in `agent_drafts` in the data folder until you create a show
from them or discard them.

## Limits

- Drafts cannot include racks, fused lines, lights or single sections of a cake.
- The saved-show tools omit authorization codes, audio files and paths,
  map coordinates, addresses and runtime payloads. Agents with MCP access
  can share inventory, receiver details, show names, cue labels, timing and
  relative layouts with their model provider.
- MCP access is local to this computer. The server checks both the connection's
  peer address and the HTTP `Host` header for loopback. LAN clients cannot
  connect. The access switch applies to all local agents. Turn it off when
  you are finished. These controls cover the MCP interface. They cannot
  isolate other local BYH APIs or agents that already have shell access to
  the same OS account and its files.

## Development

The desktop app serves stateless Streamable HTTP at `POST /api/mcp` on the
existing app port. The stdio helper relays every request to the same route.
The old `POST /api/agent` tool endpoint enforces the same checks. Agent grants,
token hashes and access settings live in `agent-connections.sqlite` under the
host config directory, separate from show database backups. Managed desktop
credentials are encrypted using Electron safeStorage. The installer registers
a helper with a connection ID. Only the main window can request management
actions through the Electron bridge.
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
