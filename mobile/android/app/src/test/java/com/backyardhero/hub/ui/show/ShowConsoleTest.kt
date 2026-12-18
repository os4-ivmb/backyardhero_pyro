package com.backyardhero.hub.ui.show

import com.backyardhero.hub.session.RECEIVER_ONLINE_MS
import com.backyardhero.hub.session.ReceiverState
import com.backyardhero.hub.session.ShowPhase
import com.backyardhero.hub.session.ShowState
import com.backyardhero.hub.show.Show
import com.backyardhero.hub.show.ShowCue
import com.backyardhero.hub.show.ShowType
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ShowConsoleTest {
    private val show = Show(
        id = 23, name = "Evening", durationSec = 6.0, importedAt = 0,
        cues = listOf(
            ShowCue(1, "RX1", 2, "A", true),
            ShowCue(2_000, "RX1", 2, "B", true),
            ShowCue(2_000, "RX1", 1, "C", true),
            ShowCue(2_000, "12", 1, "D", false),
            ShowCue(5_000, "RX1", 65, "E", true),
        ),
    )
    private val receiver = ReceiverState(
        ident = "RX1", battery = 128, lastSeenMs = 100, showId = 23, loadComplete = true,
        startReady = true, continuity = longArrayOf(2),
    )

    @Test fun onlyChecksOutputsInUseAndDistinguishesMissingReadings() {
        val checks = ShowChecks(show).read(mapOf("RX1" to receiver, "RX2" to receiver.copy(ident = "RX2")), 101, true)
        assertEquals(setOf("RX1"), checks.keys)
        val check = checks.getValue("RX1")
        assertTrue(check.online && check.loaded && check.ready)
        assertEquals(50, check.battery)
        assertEquals(3, check.outputs)
        assertEquals(1, check.connectedOutputs)
        assertEquals(listOf(1), check.open)
        assertEquals(listOf(65), check.unknown)
    }

    @Test fun excludesUnavailableOutputsAndLimitsPlaybackToMatchingShows() {
        val plan = ShowChecks(show)
        fun read(rx: ReceiverState) = plan.read(mapOf("RX1" to rx), 101, true).getValue("RX1")
        val rx = receiver.copy(cuesAvailable = 1, stateFlags = 1)
        val check = read(rx)
        assertEquals(listOf(2, 65), check.unavailable)
        assertEquals(0, check.connectedOutputs)
        assertEquals(Playback.PLAYING, check.playback)
        assertEquals(Playback.PAUSED, read(rx.copy(stateFlags = 3)).playback)
        assertNull(read(rx.copy(showId = 24)).playback)
        assertNull(read(receiver).playback)
    }

    @Test fun staleDisconnectedAndMissingReportsDoNotCountAsOnlineOrReady() {
        val checks = ShowChecks(show)
        val reports = mapOf("RX1" to receiver)
        for (result in listOf(
            checks.read(reports, 100 + RECEIVER_ONLINE_MS, true),
            checks.read(reports, 101, false),
            checks.read(emptyMap(), 101, true),
        )) {
            val check = result.getValue("RX1")
            assertFalse(check.online || check.loaded || check.ready)
            assertNull(check.battery)
            assertEquals(0, check.connectedOutputs)
            assertTrue(check.open.isEmpty())
            assertEquals(check.outputs, check.unknown.size)
        }
    }

    @Test fun readyNeedsThisTimelineAndACompleteLoad() {
        val reports = mapOf("RX1" to receiver)
        val plan = ShowChecks(show)
        for (result in listOf(
            plan.read(mapOf("RX1" to receiver.copy(showId = 24)), 101, true),
            plan.read(mapOf("RX1" to receiver.copy(loadComplete = false)), 101, true),
            ShowChecks(show.copy(type = ShowType.MANUAL_SEQUENCE)).read(reports, 101, true),
        )) {
            val check = result.getValue("RX1")
            assertTrue(check.online)
            assertFalse(check.loaded || check.ready)
        }
    }

    @Test fun timelineCursorSkipsSimultaneousCuesAndFreezesWhilePaused() {
        val run = ShowState(phase = ShowPhase.RUNNING, show = show, startAtMs = 1_000)
        assertEquals(0, show.nextCueIndex(run.elapsedMs(999)))
        assertEquals(1, show.nextCueIndex(run.elapsedMs(2_999)))
        assertEquals(4, show.nextCueIndex(run.elapsedMs(3_000)))
        assertEquals(5, show.nextCueIndex(run.elapsedMs(6_000)))
        val paused = run.copy(phase = ShowPhase.PAUSED, pausedAtMs = 3_010)
        assertEquals(2_010L, paused.elapsedMs(9_000))
        assertEquals(4, show.nextCueIndex(paused.elapsedMs(9_000)))
    }

    @Test fun stepDisplayDoesNotAdvanceUntilSendingFinishes() {
        val sending = ShowState(sequenceIndex = 2, sequenceFiring = true)
        assertEquals(1, sending.displayedStep())
        assertEquals(2, sending.copy(sequenceFiring = false).displayedStep())
        assertEquals(0, ShowState().displayedStep())
    }
}
