package com.backyardhero.hub.session

import android.app.Application
import com.backyardhero.hub.net.DongleLink
import com.backyardhero.hub.net.LinkState
import com.backyardhero.hub.proto.Cmd
import com.backyardhero.hub.proto.Inbound
import com.backyardhero.hub.proto.LineParser
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [35])
class VirtualSwitchSessionTest {
    private class Link : DongleLink {
        override val state = MutableStateFlow<LinkState>(LinkState.NoHub)
        override val lines = MutableSharedFlow<String>(extraBufferCapacity = 64)
        val sent = mutableListOf<String>()
        override fun send(line: String): Boolean { sent += line; return true }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
    private val link = Link()
    private val session = HubSession(RuntimeEnvironment.getApplication(), scope, link).also { it.start() }
    private val events = mutableListOf<String>().also { list -> scope.launch { session.events.collect { list += it } } }

    @After fun stop() = scope.cancel()

    private fun gpio(armed: Boolean = false, ok: Boolean = true, by: Long = 0) = link.lines.tryEmit(
        """{"gpio":"gpio_status","switchless_base":true,"start_stop":1,"armed":${if (armed) 0 else 1},""" +
            """"man_fire":1,"vsw":{"ok":$ok,"by":$by}}"""
    )

    @Test fun ownershipComesFromTheHelloAndRefusalsAreShown() {
        link.lines.tryEmit("""{"type":"hello","cid":3,"fw":60}""")
        gpio()
        session.setVirtualSwitch(VirtualSwitch.ARM, true)
        val command = link.sent.last { it.startsWith("vsw ") }.split(' ')
        assertEquals(listOf("vsw", "arm", "1"), command.take(3))
        assertFalse("only a report moves the switch", session.switches.value.armed)
        link.lines.tryEmit("""{"type":"vsw","t":"not-ours","ok":false,"err":"other phone"}""")
        assertTrue(events.isEmpty())
        link.lines.tryEmit("""{"type":"vsw","t":"${command[3]}","ok":false,"err":"Another device controls the switches."}""")
        assertEquals(listOf("Arm: Another device controls the switches."), events)

        gpio(armed = true, by = 3)
        assertTrue(session.switches.value.armed)
        assertFalse(session.switches.value.virtual!!.otherDevice)
        gpio(armed = true, by = 4)
        assertTrue(session.switches.value.virtual!!.otherDevice)
        val before = link.sent.count { it.startsWith("vsw ") }
        session.setVirtualSwitch(VirtualSwitch.START, true)
        assertEquals("not sent when it can't be allowed", before, link.sent.count { it.startsWith("vsw ") })
        session.setVirtualSwitch(VirtualSwitch.ARM, false)
        assertEquals(before + 1, link.sent.count { it.startsWith("vsw ") })
    }

    @Test fun usbHasNoHelloAndOwnsTheUsbId() {
        gpio(armed = true, by = 4294967295)
        assertFalse(session.switches.value.virtual!!.otherDevice)
        gpio(armed = true, by = 2)
        assertTrue(session.switches.value.virtual!!.otherDevice)
    }

    @Test fun aBaseWithRealSwitchesHasNoPanel() {
        val line = """{"gpio":"gpio_status","start_stop":1,"armed":0,"man_fire":1}"""
        assertNull((LineParser.parse(line) as Inbound.Gpio).status.virtual)
        link.lines.tryEmit(line)
        assertNull(session.switches.value.virtual)
        session.setVirtualSwitch(VirtualSwitch.ARM, false)
        assertTrue(link.sent.none { it.startsWith("vsw ") })
        assertEquals("vsw manual 0 t", Cmd.virtualSwitch("manual", false, "t"))
    }
}
