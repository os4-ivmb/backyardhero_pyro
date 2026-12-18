package com.backyardhero.hub.ui.show

import com.backyardhero.hub.session.ReceiverState
import com.backyardhero.hub.session.ShowPhase
import com.backyardhero.hub.session.ShowState
import com.backyardhero.hub.show.Show
import com.backyardhero.hub.ui.receivers.capacity

internal enum class Playback { PLAYING, PAUSED, IDLE }

/** A cue may appear more than once in the show. Continuity counts physical outputs. */
internal data class ReceiverCheck(
    val online: Boolean,
    val battery: Int?,
    val loaded: Boolean,
    val ready: Boolean,
    val playback: Playback?,
    val outputs: Int,
    val open: List<Int>,
    val unknown: List<Int>,
    val unavailable: List<Int>,
) {
    val connectedOutputs: Int get() = outputs - open.size - unknown.size - unavailable.size
}

/** The set of outputs doesn't change with telemetry. Transmit-only zones have no checks. */
internal class ShowChecks(private val show: Show) {
    private val outputs by lazy {
        show.receivers.associateWith { ident ->
            show.cuesFor(ident).map { it.target }.distinct().sorted()
        }
    }

    fun read(receivers: Map<String, ReceiverState>, now: Long, linked: Boolean): Map<String, ReceiverCheck> =
        outputs.mapValues { (ident, targets) ->
            val rx = receivers[ident]?.takeIf { linked && it.online(now) }
            val timeline = rx?.takeIf { !show.isSequence && it.showId == show.id }
            val capacity = rx?.capacity
            val open = mutableListOf<Int>()
            val unknown = mutableListOf<Int>()
            val unavailable = mutableListOf<Int>()
            for (target in targets) {
                if (capacity != null && target > capacity) unavailable.add(target)
                else when (rx?.hasContinuity(target)) {
                    true -> Unit
                    false -> open.add(target)
                    null -> unknown.add(target)
                }
            }
            ReceiverCheck(
                online = rx != null,
                battery = rx?.batteryPct,
                loaded = timeline?.loadComplete == true,
                ready = timeline?.loadComplete == true && timeline.startReady,
                playback = when {
                    timeline?.stateFlags == null -> null
                    timeline.paused == true -> Playback.PAUSED
                    timeline.playing == true -> Playback.PLAYING
                    else -> Playback.IDLE
                },
                outputs = targets.size,
                open = open,
                unknown = unknown,
                unavailable = unavailable,
            )
        }
}

/** The session advances the cursor *before* sending the first cue of an interval step. */
internal fun ShowState.displayedStep(): Int =
    (sequenceIndex - if (sequenceFiring) 1 else 0).coerceAtLeast(0)

internal fun ShowState.elapsedMs(now: Long): Long {
    val start = startAtMs ?: return 0
    val end = when (phase) {
        ShowPhase.PAUSED -> pausedAtMs ?: start
        ShowPhase.RUNNING -> now
        else -> start
    }
    return (end - start).coerceAtLeast(0)
}

/** Timeline exports are time-sorted. Move past all simultaneous cues in one update. */
internal fun Show.nextCueIndex(elapsedMs: Long): Int {
    var low = 0
    var high = cues.size
    while (low < high) {
        val mid = low + (high - low) / 2
        if (cues[mid].fireTimeMs <= elapsedMs) low = mid + 1 else high = mid
    }
    return low
}
