package com.backyardhero.hub.ui.settings

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import com.backyardhero.hub.session.LogLine
import com.backyardhero.hub.ui.ComposeTestApplication
import com.backyardhero.hub.ui.theme.ByhTheme
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = ComposeTestApplication::class, sdk = [35])
class HubConsoleTest {
    @get:Rule val compose = createComposeRule()

    @Test fun newestLineStaysVisibleWhenTheFullBufferRollsOver() {
        val log = MutableStateFlow(List(300) { LogLine(it.toLong(), false, "Message $it") })
        compose.setContent { ByhTheme { HubConsole(log) } }
        compose.onNodeWithText("Message 299", substring = true).assertIsDisplayed()
        compose.runOnIdle { log.value = log.value.drop(1) + LogLine(300, false, "Message 300") }
        compose.onNodeWithText("Message 300", substring = true).assertIsDisplayed()
    }

    @Test fun pauseUnsubscribesAndResumeReappliesTheCurrentFilters() {
        val log = MutableStateFlow(listOf(LogLine(1, false, "ERR RX1")))
        compose.setContent { ByhTheme { HubConsole(log) } }
        compose.onNodeWithText("ERR RX1", substring = true).assertIsDisplayed()
        compose.onNodeWithText("Pause log").performClick()
        compose.runOnIdle {
            assertEquals(0, log.subscriptionCount.value)
            log.value = listOf(LogLine(2, false, "ERR RX2"), LogLine(2, true, "sync RX1"))
        }

        compose.onNodeWithText("Issues").performClick()
        compose.onNode(hasSetTextAction()).performTextInput("rx1")
        compose.onNodeWithText("Paused · 1 of 1").assertExists()
        compose.onNodeWithText("ERR RX1", substring = true).assertExists()
        compose.onNodeWithText("Resume log").performClick()
        compose.onNodeWithText("No matching messages").assertExists()
        compose.onNodeWithContentDescription("Clear search").performClick()
        compose.onNodeWithText("Live · 1 of 2").assertExists()
        compose.onNodeWithText("ERR RX2", substring = true).assertExists()
    }

    @Test fun resumeWorksBeforeTheFirstMessageArrives() {
        val log = MutableStateFlow<List<LogLine>>(emptyList())
        compose.setContent { ByhTheme { HubConsole(log) } }
        compose.onNodeWithText("Pause log").performClick()
        compose.runOnIdle { log.value = listOf(LogLine(1, false, "C+ RX3")) }
        compose.onNodeWithText("Resume log").performClick()
        compose.onNodeWithText("C+ RX3", substring = true).assertExists()
    }
}
