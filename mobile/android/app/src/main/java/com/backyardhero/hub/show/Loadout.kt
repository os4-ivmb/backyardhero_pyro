package com.backyardhero.hub.show

import com.backyardhero.hub.net.int
import com.backyardhero.hub.net.str
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

internal fun JsonObject.rows(key: String) = (this[key] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
private fun JsonObject.strings(key: String) = (this[key] as? JsonArray).orEmpty()
    .mapNotNull { (it as? JsonPrimitive)?.contentOrNull }

internal fun gridLabel(key: String): String {
    var col = (key.substringBefore('_').toIntOrNull() ?: return key) + 1
    val row = (key.substringAfter('_').toIntOrNull() ?: return key) + 1
    var letters = ""
    while (col > 0) {
        letters = ('A' + ((col - 1) % 26)) + letters
        col = (col - 1) / 26
    }
    return letters + row
}

internal data class Pick(val key: String, val title: String, val note: String, val qty: Int = 0)
internal data class Kit(val id: String, val name: String, val color: String?, val shells: List<Pick>) {
    val keys = shells.map { it.key }
}
internal data class Connection(val pick: Pick, val address: String, val path: List<String>, val color: String?)
internal data class Position(val key: String, val pos: String, val kit: Kit, val number: String, val links: List<Connection>)
internal data class Rack(
    val name: String, val cols: Int, val rows: Int, val grid: Map<String, Position>, val links: List<Connection>,
) {
    val keys = grid.values.map { it.key } + links.map { it.pick.key }
}
internal data class Output(val key: String, val target: Int, val items: List<ShowCue>)
internal data class ReceiverPlan(val zone: String, val label: String, val slots: Int?, val outputs: List<Output>) {
    val keys = outputs.map { it.key }
}

private fun JsonObject.shellNumber() = int("number")?.let { "#$it" } ?: "Any"

// Independent of playback state. Derive all parent totals from the actual
// tasks, including distinct output positions when several items share one.
internal class Loadout(show: Show) {
    private val plan = show.loadout ?: JsonObject(emptyMap())
    private val used = if (!show.isSequence) show.cues else show.groupedSteps().flatMap { it.second }
    val inventory = if (show.loadout != null) plan.rows("inventory").mapIndexed { i, row ->
        Pick("i$i", row.str("name").orEmpty(), row.str("detail").orEmpty().replace(Regex("^K[0-9]+ · Shells$"), "Shells"), row.int("qty") ?: 1)
    } else {
        // Early v1 files only carry the cue names, types and multiples.
        used.filterNot { it.itemType == "RACK_SHELLS" }.groupBy { it.name to it.itemType }
            .entries.sortedBy { it.key.first }.mapIndexed { i, (product, items) ->
                Pick("i$i", product.first.ifBlank { "Unnamed item" }, product.second.orEmpty().replace('_', ' '),
                    items.sumOf { it.multiple })
            }
    }
    val kits = plan.rows("kits").mapIndexed { i, kit ->
        Kit(kit.str("id").orEmpty(), kit.str("name").orEmpty(), kit.str("color"),
            kit.rows("shells").mapIndexed { j, shell ->
                Pick("k$i/$j", shell.shellNumber(), shell.str("description").orEmpty(), shell.int("qty") ?: 1)
            })
    }
    val racks = plan.rows("racks").mapIndexed { i, rack ->
        val links = rack.rows("links").mapIndexed { j, link ->
            val positions = link.strings("positions")
            val address = link.str("zone")?.let { "$it:${link.int("target")}" } ?: "Unassigned"
            val title = listOfNotNull(address, link.str("title"), link.str("length"))
                .filter { it.isNotBlank() }.joinToString(" · ")
            Connection(Pick("r$i/l$j", title, positions.joinToString(" → ", transform = ::gridLabel)),
                address, positions, link.str("color"))
        }
        val byPosition = links.flatMap { link -> link.path.map { it to link } }.groupBy({ it.first }, { it.second })
        val grid = rack.rows("cells").mapNotNull { cell ->
            val pos = cell.str("pos") ?: return@mapNotNull null
            val kit = kits.find { it.id == cell.str("kit") } ?: return@mapNotNull null
            pos to Position("r$i/$pos", pos, kit, cell.shellNumber(), byPosition[pos].orEmpty())
        }.toMap()
        Rack(rack.str("name") ?: "Rack ${i + 1}", (rack.int("cols") ?: 1).coerceIn(1, 256),
            (rack.int("rows") ?: 1).coerceIn(1, 256), grid, links)
    }
    val warnings = plan.strings("warnings") + if (show.loadout == null)
        listOf("This file has cue data only. Export it again from the host for full inventory and rack details.")
        else emptyList()
    val receivers = used.groupBy { it.zone }.map { (zone, rows) ->
        val id = if (rows.first().native) zone else "Zone $zone"
        val title = show.receiverLabels[zone]?.takeIf { it != id }?.let { "$id · $it" } ?: id
        ReceiverPlan(zone, title, show.plannedSlots[zone], rows.groupBy { it.target }.toSortedMap().map { (target, items) ->
            Output("c$zone/$target", target, items)
        })
    }
    val shells = kits.flatMap { it.keys }
    val stages = listOf(inventory.map { it.key }, shells + racks.flatMap { it.keys }, receivers.flatMap { it.keys })
}

internal fun JsonObject.remapLoadout(from: String, dest: String): JsonObject {
    val updated = rows("racks").map { rack ->
        val links = rack.rows("links").map { link ->
            if (link.str("zone") == from) JsonObject(link + ("zone" to JsonPrimitive(dest))) else link
        }
        JsonObject(rack + ("links" to JsonArray(links)))
    }
    return JsonObject(this + ("racks" to JsonArray(updated)))
}

internal data class RunSpan(val link: Connection, val first: Int, val last: Int)

// Put one check under the whole run, even when the line crosses an empty
// position. Overlapping assignments need separate caption rows.
internal fun Rack.captions(): Map<Int, List<List<RunSpan>>> {
    val spans = mutableMapOf<Int, MutableList<RunSpan>>()
    for (link in links) {
        var previousRow: Int? = null
        var previousCol = 0
        for (pos in link.path) {
            val col = pos.substringBefore('_').toIntOrNull() ?: continue
            val row = pos.substringAfter('_').toIntOrNull() ?: continue
            if (col !in 0 until cols || row !in 0 until rows) continue
            val group = spans.getOrPut(row) { mutableListOf() }
            if (previousRow == row && (minOf(col, previousCol) + 1 until maxOf(col, previousCol)).none { "${it}_$row" in grid }) {
                val last = group.removeAt(group.lastIndex)
                group += RunSpan(link, minOf(last.first, col), maxOf(last.last, col))
            } else group += RunSpan(link, col, col)
            previousRow = row
            previousCol = col
        }
    }
    return spans.mapValues { (_, group) ->
        val lanes = mutableListOf<MutableList<RunSpan>>()
        for (span in group.sortedBy { it.first }) {
            val available = lanes.firstOrNull { it.last().last < span.first }
            if (available != null) available.add(span) else lanes.add(mutableListOf(span))
        }
        lanes
    }
}
