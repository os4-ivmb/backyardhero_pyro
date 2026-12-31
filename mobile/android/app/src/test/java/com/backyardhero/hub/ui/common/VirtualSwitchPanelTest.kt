package com.backyardhero.hub.ui.common

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.backyardhero.hub.session.Switches
import com.backyardhero.hub.session.VirtualControl
import com.backyardhero.hub.session.VirtualSwitch
import com.backyardhero.hub.ui.ComposeTestApplication
import com.backyardhero.hub.ui.theme.ByhTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = ComposeTestApplication::class, sdk = [35], qualifiers = "w360dp-h780dp-mdpi")
class VirtualSwitchPanelTest {
    @get:Rule val compose = createComposeRule()
    private val sent = mutableListOf<Pair<VirtualSwitch, Boolean>>()
    private val state = mutableStateOf(Switches(known = true))

    private fun show(switches: Switches) {
        state.value = switches
        compose.setContent { ByhTheme { VirtualSwitchPanel(state.value, { s, on -> sent += s to on }) } }
    }

    private val mine = Switches(known = true, virtual = VirtualControl(canEnable = true, otherDevice = false))

    @Test fun aBaseWithRealSwitchesShowsNothing() {
        show(Switches(known = true, armed = true))
        compose.onNodeWithText("Arm").assertDoesNotExist()
    }

    @Test fun armAsksFirstAndTheDisplayFollowsTheBase() {
        show(mine)
        compose.onNodeWithText("Arm").performClick()
        assertTrue(sent.isEmpty())
        compose.onNodeWithText("Cancel").performClick()
        assertTrue(sent.isEmpty())
        compose.onNodeWithText("Show start").performClick()
        compose.onNodeWithText("Arm").performClick()
        compose.onNodeWithText("Turn Arm on?").assertExists()
        // A report changing under the question withdraws it.
        compose.runOnIdle { state.value = mine.copy(startEngaged = true) }
        compose.onNodeWithText("Turn Arm on?").assertDoesNotExist()
        assertEquals(listOf(VirtualSwitch.START to true), sent)
        compose.onNodeWithText("Arm").assertIsOff()
        compose.runOnIdle { state.value = mine.copy(armed = true) }
        compose.onNodeWithText("Arm").assertIsOn().performClick()   // off needs no question
        assertEquals(VirtualSwitch.ARM to false, sent.last())
    }

    @Test fun anotherDeviceInControlLeavesOnlyArmOff() {
        show(mine.copy(armed = true, startEngaged = true, virtual = VirtualControl(true, otherDevice = true)))
        compose.onNodeWithText("Arm").assertIsEnabled()
        compose.onNodeWithText("Show start").assertIsNotEnabled()
        compose.onNodeWithText("Manual fire").assertIsNotEnabled()
        compose.runOnIdle { state.value = state.value.copy(armed = false) }
        compose.onNodeWithText("Arm").assertIsNotEnabled()
    }

    @Test fun defaultPasswordBlocksTurningOn() {
        show(mine.copy(startEngaged = true, virtual = VirtualControl(canEnable = false, otherDevice = false)))
        compose.onNodeWithText("Arm").assertIsNotEnabled()
        compose.onNodeWithText("Show start").assertIsEnabled()
        compose.onNodeWithText("Set your own hub password", substring = true).assertExists()
    }
}
