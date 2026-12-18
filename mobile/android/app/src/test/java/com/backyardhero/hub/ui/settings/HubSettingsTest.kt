package com.backyardhero.hub.ui.settings

import com.backyardhero.hub.session.LogHistory
import com.backyardhero.hub.session.LogLine
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class HubSettingsTest {
    private fun received(message: String) = LogLine(10, false, message)
    private fun sent(message: String) = LogLine(10, true, message)

    @Test fun searchCombinesWithDirectionAndPreservesOrderAndDuplicates() {
        val rows = listOf(sent("sync RX12"), received("C+ RX12"), sent("sync RX23"), sent("sync RX12"))
        assertSame(rows, filterLog(rows, LogFilter.ALL, " "))
        assertEquals(listOf(rows[0], rows[3]), filterLog(rows, LogFilter.SENT, " rx12 "))
        assertEquals(listOf(rows[1]), filterLog(rows, LogFilter.RECEIVED, "rx12"))
        assertTrue(filterLog(rows, LogFilter.ALL, "RX7").isEmpty())
    }

    @Test fun issuesIncludeHubAndTraceWarningsWithoutHidingSuccessfulTracesInTraceView() {
        val ok = received("TR x RX4 ok=1 ack=1/10/32")
        val failed = received("TR x RX5 ok=0 ack=0/0/0")
        val empty = received("TR s RX6 empty=1")
        val issues = listOf(
            failed, empty, sent("(not sent) sync RX4"), received("C? bad command"),
            received("CV invalid"), received("ERR unknown"), received("WARN queue"), received("TX ERR: radio"),
            received("""{"type": "hub_warn", "msg": "full"}"""),
            received("""{"type":"wifi_cfg", "ok": false}"""),
        )
        val rows = listOf(ok, received("C+ RX4"), sent("wifi_get")) + issues
        assertEquals(issues, filterLog(rows, LogFilter.ISSUES, ""))
        assertEquals(listOf(ok, failed, empty), filterLog(rows, LogFilter.TRACE, ""))
        assertEquals(listOf(failed), filterLog(rows, LogFilter.TRACE, "rx5"))
    }

    @Test fun pausedSnapshotRetainsRedactedLinesAfterBufferRollover() {
        val history = LogHistory()
        history.append(sent("""wifi_set {"pass":"secret123"}"""))
        history.append(received("C+ RX1"))
        val paused = history.snapshot()
        repeat(400) { history.append(received("C+ RX2")) }
        assertTrue(filterLog(paused, LogFilter.ALL, "secret123").isEmpty())
        assertEquals(listOf(received("C+ RX1")), filterLog(paused, LogFilter.RECEIVED, ""))
        assertTrue(filterLog(history.snapshot(), LogFilter.ALL, "RX1").isEmpty())
    }

    @Test fun ssidLengthCountsUtf8BytesAndRejectsControlCharacters() {
        assertTrue(isValidNetworkName("A".repeat(32)))
        assertTrue(isValidNetworkName("é".repeat(16)))
        assertFalse(isValidNetworkName("é".repeat(16) + "A"))
        assertFalse(isValidNetworkName(""))
        assertFalse(isValidNetworkName("My\nhub"))
        assertFalse(isValidNetworkName("My\u007fhub"))
    }

    @Test fun passwordMatchesFirmwarePrintableAsciiBounds() {
        assertTrue(isValidHubPassword("1234567 "))
        assertTrue(isValidHubPassword("~".repeat(63)))
        assertFalse(isValidHubPassword("short"))
        assertFalse(isValidHubPassword("A".repeat(64)))
        assertFalse(isValidHubPassword("äbcdefgh"))
        assertFalse(isValidHubPassword("1234567\t"))
    }
}
