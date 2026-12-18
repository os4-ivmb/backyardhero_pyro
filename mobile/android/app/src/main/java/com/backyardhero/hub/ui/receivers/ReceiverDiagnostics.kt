package com.backyardhero.hub.ui.receivers

import com.backyardhero.hub.session.ReceiverState

/** Sort RX2 before RX10, without reordering a list as telemetry changes. */
val identOrder = Comparator<String> { a, b ->
    val pa = a.takeWhile { !it.isDigit() }
    val pb = b.takeWhile { !it.isDigit() }
    if (pa != pb) return@Comparator pa.compareTo(pb)
    val na = a.drop(pa.length).toIntOrNull()
    val nb = b.drop(pb.length).toIntOrNull()
    if (na != null && nb != null) na.compareTo(nb) else a.compareTo(b)
}

private val identToken = Regex("""([A-Z]+)(\d+)(?:-([A-Z]*)(\d+))?""")

/** Accept RX12, RX1-RX8 or RX1-8. Reject the whole entry on a malformed token. */
fun parseIdentList(text: String): List<String> {
    val out = linkedSetOf<String>()
    for (token in text.uppercase().split(',', ' ', '\n', '\t')) {
        if (token.isBlank()) continue
        val (prefix, start, endPrefix, end) = identToken.matchEntire(token)?.destructured ?: return emptyList()
        val first = start.toIntOrNull() ?: return emptyList()
        if (end.isEmpty()) {
            out += token
        } else {
            val last = end.toIntOrNull() ?: return emptyList()
            if (endPrefix.isNotEmpty() && endPrefix != prefix) return emptyList()
            if (last < first || last - first >= 64) return emptyList()
            for (n in first..last) out += "$prefix$n"
        }
        if (out.size > 64) return emptyList()
    }
    return out.toList()
}

/** A missing config is different from a receiver reporting zero boards. */
internal val ReceiverState.capacity: Int?
    get() = when {
        noBoardsDetected == true -> 0
        else -> cuesAvailable?.takeIf { it >= 0 } ?: numBoards?.takeIf { it > 0 }?.times(8)
    }

internal enum class Freshness { FRESH, AGING, OFFLINE, UNKNOWN }

internal data class ReceiverHealth(
    val freshness: Freshness,
    val lowBattery: Boolean,
    val weakLink: Boolean,
    val registered: Boolean,
    val capacity: Int?,
    val planned: Int?,
    val connected: Int,
    val open: Int,
    val unknown: Int,
    val unavailable: Int,
) {
    val online get() = freshness == Freshness.FRESH || freshness == Freshness.AGING
    val assigned get() = connected + open + unknown + unavailable
    val shortfall get() = capacity != null && planned != null && planned > capacity
    val needsAttention get() = !online || !registered || lowBattery || weakLink ||
        capacity == 0 || shortfall || (assigned > 0 && (capacity == null || connected != assigned))
}

/** Count distinct assigned outputs. Stale or missing continuity never counts as connected. */
internal fun ReceiverState.health(
    now: Long,
    linked: Boolean,
    registered: Boolean,
    targets: Set<Int>,
    planned: Int? = null,
): ReceiverHealth {
    val fresh = linked && online(now)
    val freshness = when {
        lastSeenMs == null -> Freshness.UNKNOWN
        !fresh -> Freshness.OFFLINE
        now - lastSeenMs > 4_000 -> Freshness.AGING
        else -> Freshness.FRESH
    }
    val count = capacity
    var connected = 0
    var open = 0
    var unavailable = 0
    for (target in targets) {
        if (count != null && target > count) {
            unavailable++
        } else if (fresh) {
            when (hasContinuity(target)) {
                true -> connected++
                false -> open++
                null -> Unit
            }
        }
    }
    return ReceiverHealth(
        freshness, fresh && (batteryPct ?: 100) < 20, fresh && (successPct ?: 100) < 60,
        registered, count, planned, connected, open, targets.size - connected - open - unavailable, unavailable,
    )
}
