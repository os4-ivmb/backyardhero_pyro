package com.backyardhero.hub.show

import com.backyardhero.hub.net.int
import com.backyardhero.hub.net.str
import kotlinx.serialization.json.*
import java.util.Locale

// A cloud download carries the raw builder payload, without the host export's
// projection. Resolve it once, before ShowStore drops the builder-only fields.
private fun JsonObject.obj(key: String) = this[key] as? JsonObject
private fun JsonObject.number(key: String) = str(key)?.toDoubleOrNull() ?: 0.0
private fun JsonObject.quantity() = (int("multiple") ?: 1).coerceAtLeast(1)
private fun JsonObject.path() = ((get("rackCells") ?: obj("fireableItem")?.get("cells")) as? JsonArray)
    .orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
    .filter { it.matches(Regex("[0-9]{1,3}_[0-9]{1,3}")) && it.substringBefore('_').toInt() < 256 && it.substringAfter('_').toInt() < 256 }
private fun JsonObject.snapshot(): List<JsonObject?> = when (val value = obj("fireableItem")?.get("cellData")) {
    is JsonArray -> value.map { it as? JsonObject }
    is JsonObject -> listOf(value)
    else -> emptyList()
}

internal fun rawDetail(row: JsonObject): String? = when (row.str("type")) {
    "RACK_SHELLS" -> listOfNotNull(row.str("rackName") ?: row.str("name"), row.path().joinToString(" → ", transform = ::gridLabel)).joinToString(" · ")
    "FUSED_LINE" -> row.rows("steps").joinToString(" → ") { (it.str("name") ?: "Item") + " ×" + it.quantity() }
    "AERIAL_SHELL" -> row.int("shellNumber")?.let { "#$it" }
    else -> null
}

internal fun loadoutInventoryIds(items: List<JsonObject>, racks: List<JsonObject>): Set<String> = buildSet {
    fun collect(row: JsonObject) {
        row.str("itemId")?.let(::add)
        row.obj("fireableItem")?.obj("fuse")?.str("type")?.let(::add)
        row.snapshot().forEach { it?.str("shellId")?.let(::add) }
        (row.obj("fusedShellLine") ?: row).rows("shells").forEach { it.str("id")?.let(::add) }
    }
    items.forEach { row -> collect(row); row.rows("steps").forEach(::collect) }
    racks.forEach { rack ->
        rack.obj("cells")?.values?.forEach { (it as? JsonObject)?.str("shellId")?.let(::add) }
        rack.obj("fuses")?.values?.forEach { (it as? JsonObject)?.str("type")?.let(::add) }
    }
}

internal fun rawLoadout(items: List<JsonObject>, source: JsonObject?): JsonObject {
    val inventory = source?.rows("inventory").orEmpty().associateBy { it.str("id") }
    val racks = source?.rows("racks").orEmpty().associateBy { it.str("id") }
    val warnings = linkedSetOf<String>()
    data class Product(val name: String, val detail: String, var qty: Int = 0)
    val products = mutableMapOf<String, Product>()
    val kits = mutableMapOf<String, MutableMap<Int?, Int>>()
    val names = mutableMapOf<String, String>()
    val sections = mutableMapOf<String, MutableMap<String, Int>>()
    fun shell(id: String?, number: Int?, count: Int = 1, name: String? = null) {
        if (id == null) {
            warnings.add("Shell details are missing. Refresh the show from the host.")
            return
        }
        names[id] = inventory[id]?.str("name") ?: name ?: names[id] ?: "Shell kit $id"
        val usage = kits.getOrPut(id) { mutableMapOf() }
        usage[number] = (usage[number] ?: 0) + count
    }
    fun collect(row: JsonObject) {
        val id = row.str("itemId")
        val name = inventory[id]?.str("name") ?: row.str("name") ?: "Unnamed item"
        val line = row.obj("fusedShellLine") ?: row
        when {
            row.str("type") == "RACK_SHELLS" -> Unit
            line["shells"] is JsonArray -> line.rows("shells").forEach {
                shell(it.str("id"), it.int("shellNumber"), name = it.str("name"))
            }
            row.str("type") == "AERIAL_SHELL" -> shell(id ?: name, row.int("shellNumber"), row.quantity(), name)
            else -> {
                val type = row.str("type").orEmpty().replace('_', ' ')
                val key = id ?: "$name/$type"
                val product = products.getOrPut(key) { Product(name, type) }
                val section = row.str("segmentId")
                if (section == null) product.qty += row.quantity() else {
                    val counts = sections.getOrPut(key) { mutableMapOf() }
                    counts[section] = (counts[section] ?: 0) + row.quantity()
                }
            }
        }
    }
    items.forEach { if (it.str("type") == "FUSED_LINE") it.rows("steps").forEach(::collect) else collect(it) }
    sections.forEach { (key, counts) -> products.getValue(key).qty += counts.values.max() }
    val byRack = items.filter { it.str("type") == "RACK_SHELLS" }.groupBy { it.str("rackId") }
    val grids = (racks.keys + byRack.keys).map { id ->
        val rack = racks[id]
        val cues = byRack[id].orEmpty()
        val name = rack?.str("name") ?: cues.firstOrNull()?.str("rackName") ?: "Rack $id"
        if (rack == null) warnings.add("$name shows only the positions saved with the cues.")
        var cols = rack?.int("x_rows") ?: 1
        var rows = rack?.int("y_rows") ?: 1
        val cells = mutableMapOf<String, JsonObject>()
        val links = mutableListOf<JsonObject>()
        val seen = mutableSetOf<Triple<List<String>, String?, Int?>>()
        for (cue in cues) {
            val path = cue.path()
            val saved = cue.obj("fireableItem")
            val snapshots = cue.snapshot()
            if (path.isEmpty()) warnings.add("$name is missing rack positions. Refresh the plan from the host.")
            path.forEachIndexed { i, pos ->
                if (pos in cells) return@forEachIndexed
                val cell = rack?.obj("cells")?.obj(pos) ?: snapshots.getOrNull(i)
                val kit = cell?.str("shellId")
                shell(kit, cell?.int("shellNumber"))
                if (kit == null) return@forEachIndexed
                cols = maxOf(cols, pos.substringBefore('_').toInt() + 1)
                rows = maxOf(rows, pos.substringAfter('_').toInt() + 1)
                cells[pos] = buildJsonObject {
                    put("pos", pos); put("kit", kit); put("number", cell.int("shellNumber"))
                }
            }
            if (!seen.add(Triple(path, cue.str("zone"), cue.int("target")))) continue
            val fuse = saved?.str("fuseId")?.let { rack?.obj("fuses")?.obj(it) } ?: saved?.obj("fuse")
            val material = inventory[fuse?.str("type")]
            val title = if (fuse == null) {
                if (snapshots.firstOrNull()?.str("direct") == "true") "Direct" else "Single shell"
            } else material?.str("name") ?: "Fuse ${fuse.str("type").orEmpty()}"
            links += buildJsonObject {
                put("zone", cue.str("zone")); put("target", cue.int("target"))
                put("title", title); put("positions", JsonArray(path.map(::JsonPrimitive)))
                if (fuse != null) {
                    products.getOrPut("fuse/${fuse.str("type")}") { Product(title, "Rack fuse runs") }.qty++
                    put("color", material?.str("color"))
                    val x = rack?.number("x_spacing") ?: cue.obj("rackSpacing")?.number("x")
                    val y = rack?.number("y_spacing") ?: cue.obj("rackSpacing")?.number("y")
                    if (x != null && y != null) {
                        val distance = path.zipWithNext().sumOf { (a, b) ->
                            kotlin.math.abs(a.substringBefore('_').toInt() - b.substringBefore('_').toInt()) * x +
                                kotlin.math.abs(a.substringAfter('_').toInt() - b.substringAfter('_').toInt()) * y
                        }
                        put("length", String.format(Locale.US, "%.2f in", distance + fuse.number("leadIn") + 1))
                    }
                }
            }
        }
        buildJsonObject {
            put("name", name); put("cols", cols); put("rows", rows)
            put("cells", JsonArray(cells.values.toList())); put("links", JsonArray(links))
        }
    }
    val packs = kits.entries.sortedBy { names[it.key]?.lowercase() }.mapIndexed { index, (id, usage) ->
        val name = names.getValue(id)
        products["kit/$id"] = Product(name, "Shells", usage.values.sum())
        val meta = inventory[id]?.obj("metadata")?.obj("pack_shell_data")?.rows("shells").orEmpty()
        buildJsonObject {
            put("id", id); put("name", name)
            put("color", inventory[id]?.str("color") ?: listOf("#73baff", "#f5b85f", "#c4a2ff", "#4cd6c2")[index % 4])
            put("shells", JsonArray(usage.entries.sortedBy { it.key ?: Int.MAX_VALUE }.map { (number, count) ->
                buildJsonObject {
                    put("number", number); put("qty", count)
                    if (number != null) put("description", meta.find { it.int("number") == number }?.str("description"))
                }
            }))
        }
    }
    return buildJsonObject {
        put("inventory", JsonArray(products.values.sortedBy { it.name.lowercase() }.map {
            buildJsonObject { put("name", it.name); put("qty", it.qty); put("detail", it.detail) }
        }))
        put("kits", JsonArray(packs)); put("racks", JsonArray(grids)); put("warnings", JsonArray(warnings.map(::JsonPrimitive)))
    }
}
