package com.backyardhero.hub.ui.receivers

import com.backyardhero.hub.session.ReceiverState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ReceiverDiagnosticsTest {
    private val receiver = ReceiverState(
        ident = "RX1", lastSeenMs = 1_000, battery = 200, successPct = 95,
        cuesAvailable = 72, continuity = longArrayOf(Long.MIN_VALUE or 1, 1),
    )

    @Test fun rangesAndNaturalOrder() {
        val ids = parseIdentList("rx1-RX3, RX2, rx8-10")
        assertEquals(listOf("RX1", "RX2", "RX3", "RX8", "RX9", "RX10"), ids)
        assertEquals(ids, ids.reversed().sortedWith(identOrder))
    }

    @Test fun invalidEntriesCannotPartiallyRegister() {
        for (bad in listOf("RX1, ???", "RX1-FOO2", "RX2-1", "RX1-65", "RX1-9999999999999999")) {
            assertTrue(bad, parseIdentList(bad).isEmpty())
        }
    }

    @Test fun missingConfigIsNotASixteenCueReceiver() {
        assertNull(ReceiverState("RX1").capacity)
        assertEquals(0, receiver.copy(noBoardsDetected = true).capacity)
        assertEquals(24, receiver.copy(cuesAvailable = null, numBoards = 3).capacity)
    }

    @Test fun showCoverageCountsUniqueOutputsAcrossBothMasks() {
        val health = receiver.health(1_100, true, true, setOf(1, 1, 64, 65, 66, 73))
        assertEquals(5, health.assigned)
        assertEquals(3, health.connected)
        assertEquals(1, health.open)
        assertEquals(1, health.unavailable)
        assertEquals(0, health.unknown)
        assertTrue(health.needsAttention)
    }

    @Test fun staleDisconnectedAndUnknownTelemetryAreNotOpenOrConnected() {
        for (health in listOf(
            receiver.health(9_000, true, true, setOf(1)),
            receiver.health(1_000, false, true, setOf(1)),
            receiver.copy(continuity = null).health(1_000, true, true, setOf(1)),
            receiver.copy(lastSeenMs = null).health(1_000, true, true, setOf(1)),
        )) {
            assertEquals(1, health.unknown)
            assertEquals(0, health.connected)
            assertEquals(0, health.open)
            assertTrue(health.needsAttention)
        }
    }

    @Test fun reviewIncludesReportedShortfallsAndWeakDevices() {
        val healthy = receiver.health(5_000, true, true, setOf(1))
        assertEquals(Freshness.FRESH, healthy.freshness)
        assertFalse(healthy.needsAttention)
        assertEquals(Freshness.AGING, receiver.health(5_001, true, true, emptySet()).freshness)
        assertTrue(receiver.health(1_200, true, true, setOf(1), planned = 80).needsAttention)
        assertTrue(receiver.copy(battery = 50).health(1_200, true, true, emptySet()).lowBattery)
        assertTrue(receiver.copy(successPct = 59).health(1_200, true, true, emptySet()).weakLink)
        assertTrue(receiver.health(1_200, true, false, emptySet()).needsAttention)
    }
}
