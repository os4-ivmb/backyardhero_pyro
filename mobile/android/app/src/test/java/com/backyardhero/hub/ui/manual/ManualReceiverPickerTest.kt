package com.backyardhero.hub.ui.manual

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.height
import androidx.compose.material3.Text
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.unit.dp
import com.backyardhero.hub.session.ReceiverState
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
@Config(application = ComposeTestApplication::class, sdk = [35])
class ManualReceiverPickerTest {
    @get:Rule val compose = createComposeRule()

    private fun row(label: String) =
        compose.onNodeWithText(label).fetchSemanticsNode().boundsInRoot.center.y

    @Test fun timeoutMovesTheSelectedReceiverWithoutMovingTheGrid() {
        val now = mutableLongStateOf(1000L)
        val selected = mutableStateOf("RX1")
        val receivers = mapOf("RX2" to ReceiverState("RX2", lastSeenMs = 1000L))
        compose.setContent {
            ByhTheme {
                Column {
                    ManualReceiverPicker(
                        listOf("RX1", "RX2"), receivers, now.longValue, listOf("zone:3"), selected.value,
                    ) { selected.value = it }
                    Text("Grid")
                }
            }
        }

        assertTrue(row("Online") < row("Offline"))
        assertEquals(row("Online"), row("RX2"), 1f)
        assertEquals(row("Offline"), row("RX1"), 1f)
        assertEquals(row("433 MHz"), row("Zone 3"), 1f)
        val gridPosition = row("Grid")
        compose.onNodeWithText("RX2").performClick()
        compose.runOnIdle { now.longValue += 60_000L }
        compose.onNodeWithText("RX2").assertIsSelected()
        assertEquals(row("Offline"), row("RX2"), 1f)
        assertEquals(gridPosition, row("Grid"), 1f)
    }

    @Test fun shortScreenCanReachZonesWithoutPushingTheGridAway() {
        compose.setContent {
            ByhTheme {
                Column(Modifier.height(180.dp)) {
                    ManualReceiverPicker(listOf("RX1", "RX2"), emptyMap(), 0L, listOf("zone:3"), "RX1") {}
                    Text("Grid")
                }
            }
        }

        compose.onNodeWithText("Online").assertIsDisplayed()
        val gridPosition = row("Grid")
        compose.onNodeWithText("433 MHz").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Zone 3").assertIsDisplayed()
        compose.onNodeWithText("Grid").assertIsDisplayed()
        assertEquals(gridPosition, row("Grid"), 1f)
    }
}
