package com.backyardhero.hub.show

import com.backyardhero.hub.net.int
import com.backyardhero.hub.net.str
import kotlinx.serialization.json.*

// The shared checklist uses receiver and output indices. Native progress
// uses zone and target, including old exports with no embedded loadout.
internal class HelperLoadout(private val data: Loadout) {
    private val nativeKeys = buildMap {
        data.stages.take(2).flatten().forEach { put(it, it) }
        data.receivers.forEachIndexed { i, rx ->
            rx.outputs.forEachIndexed { j, output -> put("c$i/$j", output.key) }
        }
    }

    fun toLocal(keys: List<String>) = keys.mapTo(mutableSetOf()) { nativeKeys.getValue(it) }

    fun create(show: Show, checked: Set<String>, password: String, maxHelpers: Int, hours: Int) = buildJsonObject {
        val racks = show.loadout?.rows("racks").orEmpty()
        val kits = show.loadout?.rows("kits").orEmpty()
        put("password", password)
        put("maxHelpers", maxHelpers)
        put("hours", hours)
        put("name", show.name)
        put("checked", JsonArray(nativeKeys.filterValues { it in checked }.keys.map(::JsonPrimitive)))
        putJsonObject("plan") {
            put("inventory", JsonArray(data.inventory.map { pick ->
                buildJsonObject {
                    put("name", pick.title)
                    put("detail", pick.note)
                    put("qty", pick.qty)
                }
            }))
            put("warnings", JsonArray(data.warnings.map(::JsonPrimitive)))
            // Project only display fields, even for files imported from other apps.
            put("kits", JsonArray(data.kits.mapIndexed { index, kit ->
                val shells = kits[index].rows("shells")
                buildJsonObject {
                    put("id", kit.id)
                    put("name", kit.name)
                    put("color", kit.color)
                    put("shells", JsonArray(kit.shells.mapIndexed { j, shell ->
                        buildJsonObject {
                            put("number", shells[j].int("number"))
                            put("description", shell.note)
                            put("qty", shell.qty)
                        }
                    }))
                }
            }))
            put("racks", JsonArray(data.racks.mapIndexed { i, rack ->
                val raw = racks[i]
                val cells = raw.rows("cells").associateBy { it.str("pos") }
                buildJsonObject {
                    put("name", rack.name)
                    put("rows", rack.rows)
                    put("cols", rack.cols)
                    put("cells", JsonArray(rack.grid.values.map { cell ->
                        buildJsonObject {
                            put("pos", cell.pos)
                            put("kit", cell.kit.id)
                            put("number", cells[cell.pos]?.int("number"))
                        }
                    }))
                    put("links", JsonArray(raw.rows("links").mapIndexed { j, link ->
                        buildJsonObject {
                            put("zone", link.str("zone"))
                            put("target", link.int("target"))
                            put("title", link.str("title").orEmpty())
                            put("color", link.str("color"))
                            put("length", link.str("length"))
                            put("positions", JsonArray(rack.links[j].path.map(::JsonPrimitive)))
                        }
                    }))
                }
            }))
            put("receivers", JsonArray(data.receivers.map { rx ->
                buildJsonObject {
                    put("id", rx.zone)
                    put("label", rx.label)
                    put("slots", rx.slots)
                    put("cues", JsonArray(rx.outputs.map { output ->
                        buildJsonObject {
                            put("target", output.target)
                            put("items", JsonArray(output.items.map { cue ->
                                buildJsonObject {
                                    put("name", cue.name.ifBlank { "Unnamed item" })
                                    put("qty", cue.multiple)
                                    put("detail", listOfNotNull(cue.itemType?.replace('_', ' '), cue.detail).joinToString(" · "))
                                }
                            }))
                        }
                    }))
                }
            }))
        }
    }
}
