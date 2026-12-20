package com.backyardhero.hub.show

import com.backyardhero.hub.net.bool
import com.backyardhero.hub.net.int
import com.backyardhero.hub.net.long
import com.backyardhero.hub.net.str
import com.backyardhero.hub.proto.BscFire
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import kotlin.math.max
import kotlin.math.roundToLong

enum class ShowType { TIMELINE, MANUAL_SEQUENCE }

enum class StepFireMode { SIMULTANEOUS, STAGGERED }

/** One step of a manual sequence. Cues keep the order they were exported in. */
data class ShowStep(
    val id: String,
    val fireMode: StepFireMode,
    val intervalMs: Int,
)

/** One cue as the receivers (or the sequence stepper) run it. */
data class ShowCue(
    /** ms from show t=0 (already `startTime - delay`, min 1). Unused by sequence steps. */
    val fireTimeMs: Long,
    /** Native receiver ident (e.g. RX12) or a 433 zone number. */
    val zone: String,
    /** 1-based cue on the receiver. */
    val target: Int,
    val name: String,
    val native: Boolean,
    /** Set on manual-sequence cues. Cues whose step is missing are not fired. */
    val stepId: String? = null,
    /** Optional loadout details. Neither changes the schedule. */
    val itemType: String? = null,
    val multiple: Int = 1,
    val detail: String? = null,
)

data class Show(
    /** Host DB show id; sent to receivers as the 16-bit show id. */
    val id: Int,
    val name: String,
    val cues: List<ShowCue>,
    val durationSec: Double,
    val importedAt: Long,
    val type: ShowType = ShowType.TIMELINE,
    val steps: List<ShowStep> = emptyList(),
    /** builder_shows.id when the show came from the cloud builder account. */
    val cloudId: String? = null,
    /** The cloud copy's updated_at at download time. */
    val cloudUpdatedAt: String? = null,
    val receiverLabels: Map<String, String> = emptyMap(),
    /** Slot counts from the host plan, independent of reported hardware capacity. */
    val plannedSlots: Map<String, Int> = emptyMap(),
    val loadout: JsonObject? = null,
) {
    /** Unique among stored shows: file imports are keyed by [id], cloud shows by [cloudId]. */
    val storeKey: String get() = cloudId?.let { "cloud-$it" } ?: id.toString()
    val isSequence: Boolean get() = type == ShowType.MANUAL_SEQUENCE
    // A Show is a snapshot. Keep indexes on the instance so a copy (e.g. a
    // receiver swap) gets fresh indexes and clock ticks never re-sort the show.
    val nativeCues by lazy { cues.filter { it.native } }
    val bilusocnCues by lazy { cues.filterNot { it.native } }
    val bilusocnZones by lazy { bilusocnCues.mapNotNull { it.zone.toIntOrNull() }.distinct().sorted() }
    val receivers by lazy { nativeCues.map { it.zone }.distinct().sorted() }
    val lastCueMs by lazy { cues.maxOfOrNull { it.fireTimeMs } ?: 0L }
    private val nativeById by lazy {
        nativeCues.groupBy { it.zone }.mapValues { (_, rows) -> rows.sortedBy { it.fireTimeMs } }
    }
    private val radioByZone by lazy {
        bilusocnCues.groupBy { it.zone.toIntOrNull() }.mapValues { (_, rows) -> rows.sortedBy { it.fireTimeMs } }
    }
    fun cuesFor(ident: String): List<ShowCue> = nativeById[ident].orEmpty()
    fun bilusocnCuesFor(zone: Int): List<ShowCue> = radioByZone[zone].orEmpty()

    private val groups by lazy {
        val byStep = cues.groupBy { it.stepId }
        steps.map { step -> step to byStep[step.id].orEmpty() }
    }
    /** Steps in export order, each with the cues that name it, in cue-list order. */
    fun groupedSteps(): List<Pair<ShowStep, List<ShowCue>>> = groups
}

class ShowParseException(message: String) : Exception(message)

/**
 * Accepts either the host's "Export to app" file (`format: byh-app-show`) or a
 * raw show row (`display_payload` plus optional `show_config` / `show_receivers`).
 */
object ShowParser {
    private val json = Json { ignoreUnknownKeys = true; isLenient = true }

    fun parse(text: String, fallbackName: String): Show {
        val root = runCatching { json.parseToJsonElement(text) }.getOrElse {
            throw ShowParseException("Not a JSON file")
        }
        return parseRoot(root, fallbackName)
    }

    internal fun parseRoot(root: JsonElement, fallbackName: String): Show {
        val row: JsonObject? = when (root) {
            is JsonObject -> (root["show"] as? JsonObject) ?: root
            else -> null
        }
        if (row != null && (row.str("format") == "byh-app-show" || isStoredShow(row))) {
            return parseAppExport(row, fallbackName)
        }

        val payload: JsonArray = when {
            root is JsonArray -> root
            row != null -> payloadOf(row) ?: throw ShowParseException("No display_payload / cues in this file")
            else -> throw ShowParseException("Unrecognized show format")
        }
        val kinds = row?.let { receiverKinds(it) } ?: emptyMap()
        val (type, steps) = row?.let { sequenceOf(it) } ?: (ShowType.TIMELINE to emptyList())
        val cues = payload.mapNotNull { cueFromHostItem(it, kinds) }
        val show = finish(row, fallbackName, cues, type, steps, keepOrder = type == ShowType.MANUAL_SEQUENCE)
        val validSteps = steps.map { it.id }.toSet()
        val items = payload.filterIsInstance<JsonObject>().filter {
            !show.isSequence || it.str("stepId") in validSteps
        }
        return show.copy(loadout = rawLoadout(items, row))
    }

    private fun parseAppExport(row: JsonObject, fallbackName: String): Show {
        if (row.str("format") == "byh-app-show" && row["version"] != null && row.int("version") != 1) {
            throw ShowParseException("Unsupported show version")
        }
        val type = when (row.str("type")) {
            "manual_sequence" -> ShowType.MANUAL_SEQUENCE
            "timeline", null -> ShowType.TIMELINE
            else -> throw ShowParseException("Unsupported show type")
        }
        val steps = (row["steps"] as? JsonArray)?.mapNotNull { stepFrom(it) } ?: emptyList()
        // A phone export is already a resolved plan. Never silently discard
        // a corrupt row or substitute an immediate time for a missing one.
        val cues = (row["cues"] as? JsonArray)?.mapIndexed { i, el ->
            fun invalid(): Nothing = throw ShowParseException("Invalid cue ${i + 1} in show file")
            val o = el as? JsonObject ?: invalid()
            val zone = o.str("zone")?.trim().orEmpty()
            val target = o.int("target") ?: invalid()
            if (zone.isEmpty() || target < 1 || num(o["target"]) != target.toDouble()) invalid()
            val time = o.long("timeMs") ?: o.long("t")
            if (time == null && type == ShowType.TIMELINE) invalid()
            val native = when (o.str("kind")) {
                "bilusocn" -> false
                "native" -> true
                null -> o.bool("native") ?: (zone.toIntOrNull() == null)
                else -> invalid()
            }
            ShowCue(
                fireTimeMs = max(1L, time ?: 1L),
                zone = zone,
                target = target,
                name = o.str("name") ?: "",
                native = native,
                stepId = o.str("stepId"),
                itemType = o.str("type"),
                detail = o.str("detail"),
                multiple = (o.int("multiple") ?: 1).coerceAtLeast(1),
            )
        } ?: throw ShowParseException("Export has no cues")
        return finish(row, fallbackName, cues, type, steps, keepOrder = type == ShowType.MANUAL_SEQUENCE)
    }

    private fun finish(
        row: JsonObject?,
        fallbackName: String,
        cuesIn: List<ShowCue>,
        type: ShowType,
        steps: List<ShowStep>,
        keepOrder: Boolean,
    ): Show {
        val cues = if (keepOrder) cuesIn else cuesIn.sortedBy { it.fireTimeMs }
        if (cues.isEmpty()) throw ShowParseException("The show has no cues with a receiver and target")
        if (type == ShowType.MANUAL_SEQUENCE && steps.isEmpty()) {
            throw ShowParseException("This sequence has no steps")
        }
        if (type == ShowType.MANUAL_SEQUENCE && steps.distinctBy { it.id }.size != steps.size) {
            throw ShowParseException("This sequence has duplicate step IDs")
        }
        if (cues.any { it.zone.any { ch -> ch.isWhitespace() || ch.isISOControl() } }) {
            throw ShowParseException("Invalid receiver identifier")
        }
        val id = row?.int("id") ?: (fallbackName.hashCode() and 0x7FFF).coerceAtLeast(1)
        if (id !in 1..65535) throw ShowParseException("Show id $id doesn't fit the receivers' 16-bit show id")
        val tooMany = cues.filter { it.native }.groupingBy { it.zone }.eachCount().filterValues { it > 255 }
        if (tooMany.isNotEmpty()) {
            throw ShowParseException("Receivers hold at most 255 cues; too many for ${tooMany.keys.joinToString()}")
        }
        val duration = row?.let { num(it["durationSec"]) ?: num(it["duration"]) }
            ?: (cues.maxOf { it.fireTimeMs } / 1000.0)
        val labels = mutableMapOf<String, String>()
        val slots = mutableMapOf<String, Int>()
        val entries = row?.get("show_receivers") ?: row?.get("showReceivers")
        entries?.let(::asArray)?.forEach { entry ->
            val obj = entry as? JsonObject ?: return@forEach
            val key = obj.str("id") ?: return@forEach
            obj.str("label")?.trim()?.takeIf { it.isNotBlank() }?.let { labels[key] = it }
            obj.int("cues")?.takeIf { it in 1..128 }?.let { slots[key] = it }
        }
        return Show(
            id = id,
            name = row?.str("name")?.takeIf { it.isNotBlank() } ?: fallbackName,
            cues = cues,
            durationSec = duration,
            importedAt = System.currentTimeMillis(),
            type = type,
            steps = steps,
            receiverLabels = labels,
            plannedSlots = slots,
            loadout = row?.get("loadout") as? JsonObject,
        )
    }

    private fun cueFromHostItem(el: JsonElement, kinds: Map<String, String>): ShowCue? {
        val o = el as? JsonObject ?: return null
        val zone = (o["zone"] as? JsonPrimitive)?.content?.trim().orEmpty()
        val target = (o["target"] as? JsonPrimitive)?.content?.toDoubleOrNull()?.toInt() ?: return null
        if (zone.isEmpty() || zone == "null" || target < 1) return null
        val start = num(o["startTime"]) ?: 0.0
        val delay = num(o["delay"]) ?: 0.0
        val fireMs = max(1L, ((start - delay) * 1000.0).roundToLong())
        val native = when (kinds[zone]) {
            "native" -> true
            "bilusocn" -> false
            else -> zone.toIntOrNull() == null
        }
        return ShowCue(
            fireTimeMs = fireMs,
            zone = zone,
            target = target,
            name = o.str("name") ?: "",
            native = native,
            stepId = o.str("stepId"),
            itemType = o.str("type"),
            detail = rawDetail(o),
            multiple = (o.int("multiple") ?: 1).coerceAtLeast(1),
        )
    }

    /** Files this app saved before the export format: cues carry `t` / `native`, not host `startTime`. */
    private fun isStoredShow(row: JsonObject): Boolean {
        val first = (row["cues"] as? JsonArray)?.firstOrNull() as? JsonObject ?: return false
        if (first["startTime"] != null) return false
        return first["t"] != null || first["timeMs"] != null || first["native"] != null
    }

    private fun payloadOf(row: JsonObject): JsonArray? {
        val p = row["display_payload"] ?: row["cues"] ?: row["items"] ?: return null
        return when (p) {
            is JsonArray -> p
            is JsonPrimitive -> runCatching { json.parseToJsonElement(p.content).jsonArray }.getOrNull()
            else -> null
        }
    }

    private fun receiverKinds(row: JsonObject): Map<String, String> {
        val el = row["show_receivers"] ?: row["showReceivers"] ?: return emptyMap()
        val arr = asArray(el) ?: return emptyMap()
        return arr.mapNotNull { e ->
            val o = e as? JsonObject ?: return@mapNotNull null
            val id = (o["id"] as? JsonPrimitive)?.content ?: return@mapNotNull null
            id to (o.str("kind") ?: "native")
        }.toMap()
    }

    private fun sequenceOf(row: JsonObject): Pair<ShowType, List<ShowStep>> {
        val el = row["show_config"] ?: row["showConfig"] ?: return ShowType.TIMELINE to emptyList()
        val obj = when (el) {
            is JsonObject -> el
            is JsonPrimitive -> runCatching { json.parseToJsonElement(el.content).jsonObject }.getOrNull()
            else -> null
        } ?: return ShowType.TIMELINE to emptyList()
        val type = if (obj.str("showType") == "manual_sequence") ShowType.MANUAL_SEQUENCE else ShowType.TIMELINE
        val steps = (obj["steps"] as? JsonArray)?.mapNotNull { stepFrom(it) } ?: emptyList()
        return type to steps
    }

    private fun stepFrom(el: JsonElement): ShowStep? {
        val o = el as? JsonObject ?: return null
        val id = o.str("id") ?: return null
        val mode = if (o.str("fireMode") == "staggered") StepFireMode.STAGGERED else StepFireMode.SIMULTANEOUS
        val interval = (o.int("intervalMs") ?: 100).coerceIn(1, 60_000)
        return ShowStep(id, mode, interval)
    }

    private fun asArray(el: JsonElement): JsonArray? = when (el) {
        is JsonArray -> el
        is JsonPrimitive -> runCatching { json.parseToJsonElement(el.content).jsonArray }.getOrNull()
        else -> null
    }

    private fun num(e: JsonElement?): Double? =
        (e as? JsonPrimitive)?.content?.toDoubleOrNull()?.takeIf { it.isFinite() }
}

/**
 * Point every cue aimed at [from] at [to]. [to] is an nRF ident (RX12) or a
 * Bilusocn zone number. Returns an error string, or null and the new show.
 */
fun Show.swapZone(from: String, toRaw: String): Pair<Show, String?> {
    val to = toRaw.trim()
    if (to.equals(from, ignoreCase = true)) return this to "That's already $from"
    val zoneNum = to.toIntOrNull()
    val (dest, native) = when {
        zoneNum != null && zoneNum in BscFire.ZONE_MIN..BscFire.ZONE_MAX -> zoneNum.toString() to false
        Regex("^[A-Za-z]+\\d+$").matches(to) -> to.uppercase() to true
        else -> return this to "Use a receiver ident like RX12, or a Bilusocn zone from 1 to ${BscFire.ZONE_MAX}"
    }
    if (cues.none { it.zone == from }) return this to "$from isn't in this show"
    val remapped = cues.map { cue ->
        if (cue.zone != from) cue else cue.copy(zone = dest, native = native)
    }
    val tooMany = remapped.filter { it.native }.groupingBy { it.zone }.eachCount().filterValues { it > 255 }
    if (tooMany.isNotEmpty()) return this to "${tooMany.keys.joinToString()} would have more than 255 cues"
    fun <T> Map<String, T>.moved(): Map<String, T> {
        val original = get(from) ?: return this
        return if (dest in this) this - from else (this - from) + (dest to original)
    }
    return copy(cues = remapped, receiverLabels = receiverLabels.moved(), plannedSlots = plannedSlots.moved(),
        loadout = loadout?.remapLoadout(from, dest)) to null
}

/** Imported shows, one JSON file each in the app's private storage. */
class ShowStore(private val dir: File) {
    private val json = Json { prettyPrint = false }
    private val _shows = MutableStateFlow<List<Show>>(emptyList())
    val shows = _shows.asStateFlow()
    private var initialized = false

    // Called on IO. Serialize disk changes and publish only after a successful
    // rename. An import or download needn't decode every other show again.
    @Synchronized
    fun initialize() {
        if (initialized) return
        _shows.value = dir.listFiles { f -> f.extension == "json" }
            ?.mapNotNull { f -> runCatching { decode(f.readText()) }.getOrNull() }
            ?.sortedByDescending { it.importedAt }.orEmpty()
        initialized = true
    }

    @Synchronized
    fun save(show: Show) {
        initialize()
        if (!dir.isDirectory && !dir.mkdirs()) throw IOException("Cannot create show library")
        val file = File(dir, "${show.storeKey}.json")
        val temp = File(dir, "${show.storeKey}.tmp")
        try {
            temp.writeText(encode(show))
            Files.move(temp.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } finally {
            temp.delete()
        }
        _shows.value = (_shows.value.filterNot { it.storeKey == show.storeKey } + show).sortedByDescending { it.importedAt }
    }

    @Synchronized
    fun delete(show: Show) {
        initialize()
        if (!File(dir, "${show.storeKey}.json").delete()) throw IOException("Cannot delete show")
        _shows.value = _shows.value.filterNot { it.storeKey == show.storeKey }
    }

    /**
     * Store a show downloaded from the cloud account, replacing an earlier
     * download of the same cloud show. Cloud ids are UUIDs, so the 16-bit id
     * the receivers get is derived here. It is new for every cloud revision:
     * a receiver that reports the id of a show counts as loaded, so reusing
     * the id after an edit would leave the old cues in place.
     */
    @Synchronized
    fun saveCloud(parsed: Show, cloudId: String, updatedAt: String): Show {
        initialize()
        val taken = _shows.value.map { it.id }.toSet()
        val show = parsed.copy(
            id = cloudShowId(cloudId, updatedAt, taken),
            cloudId = cloudId,
            cloudUpdatedAt = updatedAt,
        )
        save(show)
        return show
    }

    private fun encode(s: Show): String = buildJsonObject {
        put("format", "byh-app-show")
        put("version", 1)
        put("id", s.id)
        put("name", s.name)
        put("durationSec", s.durationSec)
        put("importedAt", s.importedAt)
        s.loadout?.let { put("loadout", it) }
        if (s.cloudId != null) put("cloudId", s.cloudId)
        if (s.cloudUpdatedAt != null) put("cloudUpdatedAt", s.cloudUpdatedAt)
        put("type", if (s.isSequence) "manual_sequence" else "timeline")
        put("showReceivers", buildJsonArray {
            for (zone in s.receiverLabels.keys + s.plannedSlots.keys) add(buildJsonObject {
                put("id", zone)
                s.receiverLabels[zone]?.let { put("label", it) }
                s.plannedSlots[zone]?.let { put("cues", it) }
            })
        })
        put("cues", buildJsonArray {
            for (c in s.cues) add(buildJsonObject {
                put("timeMs", c.fireTimeMs)
                put("zone", c.zone)
                put("target", c.target)
                put("name", c.name)
                put("kind", if (c.native) "native" else "bilusocn")
                if (c.detail != null) put("detail", c.detail)
                if (c.itemType != null) put("type", c.itemType)
                if (c.multiple > 1) put("multiple", c.multiple)
                if (c.stepId != null) put("stepId", c.stepId)
            })
        })
        if (s.steps.isNotEmpty()) {
            put("steps", buildJsonArray {
                for (step in s.steps) add(buildJsonObject {
                    put("id", step.id)
                    put("fireMode", if (step.fireMode == StepFireMode.STAGGERED) "staggered" else "simultaneous")
                    put("intervalMs", step.intervalMs)
                })
            })
        }
    }.toString()

    private fun decode(text: String): Show {
        // parse() stamps importedAt as "now". Keep the stored time.
        val o = json.parseToJsonElement(text).jsonObject
        val parsed = ShowParser.parseRoot(o, "Show")
        val at = (o["importedAt"] as? JsonPrimitive)?.content?.toLongOrNull() ?: parsed.importedAt
        return parsed.copy(
            importedAt = at,
            cloudId = (o["cloudId"] as? JsonPrimitive)?.content,
            cloudUpdatedAt = (o["cloudUpdatedAt"] as? JsonPrimitive)?.content,
        )
    }
}

/**
 * A receiver show id for one revision of a cloud show: stable for the same
 * (cloud id, updated_at), above the small ids host exports use, and not one
 * of [taken].
 */
internal fun cloudShowId(cloudId: String, updatedAt: String, taken: Set<Int>): Int {
    val span = CLOUD_ID_MAX - CLOUD_ID_MIN + 1
    val h = "$cloudId@$updatedAt".hashCode()
    var id = CLOUD_ID_MIN + ((h xor (h ushr 16)) and 0x7FFFFFFF) % span
    repeat(span) {
        if (id !in taken) return id
        id = if (id >= CLOUD_ID_MAX) CLOUD_ID_MIN else id + 1
    }
    return id
}

private const val CLOUD_ID_MIN = 1024
private const val CLOUD_ID_MAX = 65535
