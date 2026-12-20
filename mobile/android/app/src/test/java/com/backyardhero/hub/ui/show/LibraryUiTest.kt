package com.backyardhero.hub.ui.show

import androidx.activity.ComponentActivity
import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextInput
import androidx.lifecycle.ViewModelProvider
import com.backyardhero.hub.AppViewModel
import com.backyardhero.hub.show.Show
import com.backyardhero.hub.show.ShowCue
import com.backyardhero.hub.show.ShowStep
import com.backyardhero.hub.show.ShowStore
import com.backyardhero.hub.show.ShowType
import com.backyardhero.hub.show.StepFireMode
import com.backyardhero.hub.ui.ComposeTestApplication
import com.backyardhero.hub.ui.MainScreen
import com.backyardhero.hub.ui.receivers.ReceiversTab
import com.backyardhero.hub.ui.theme.ByhTheme
import java.io.File
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(application = ComposeTestApplication::class, sdk = [35], qualifiers = "w360dp-h780dp-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class LibraryUiTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    // A fresh factory uses this test's private files directory, even when the
    // Robolectric sandbox reuses AndroidViewModelFactory's process singleton.
    private fun viewModel(): AppViewModel = ViewModelProvider(
        compose.activity, ViewModelProvider.AndroidViewModelFactory(compose.activity.application)
    )[AppViewModel::class.java]

    private fun offlineSequence(): AppViewModel = compose.runOnUiThread {
        val vm = viewModel()
        val sequence = Show(
            5, "Evening sequence",
            listOf(ShowCue(1, "RX8", 1, "Opening", true, "first")),
            0.0, 1, type = ShowType.MANUAL_SEQUENCE,
            steps = listOf(ShowStep("first", StepFireMode.SIMULTANEOUS, 100)),
            receiverLabels = mapOf("RX8" to "Garden"),
        )
        vm.session.loadShow(sequence)
        vm
    }

    @Test fun disconnectedSequenceShowsTheBlockAndLetsYouReview() {
        val vm = offlineSequence()
        compose.setContent { ByhTheme { ShowTab(vm) {} } }
        compose.onNodeWithText("Fire step 1").assertIsNotEnabled()
        compose.onNodeWithText("Not connected to the hub").assertIsDisplayed()
        compose.onNodeWithText("Cue sheet").assertIsDisplayed()
        compose.onNodeWithText("Bind hardware button").assertDoesNotExist()
        compose.onNodeWithText("Swap").assertDoesNotExist()
    }

    @Test fun receiverAssignmentsCanBeReviewedWithoutContinuityData() {
        val vm = offlineSequence()
        compose.setContent { ByhTheme { Surface { ReceiversTab(vm) } } }
        compose.onNodeWithText("RX8 · Garden").assertIsDisplayed()
        compose.onNodeWithContentDescription("Cue 1, Continuity unknown, assigned")
            .performScrollTo().performClick()
        compose.onNodeWithText("Step 1 · Opening").assertIsDisplayed()
    }

    @Test
    @Config(qualifiers = "w640dp-h320dp-land-mdpi")
    fun connectActionsRemainReachableInLandscape() {
        val vm = compose.runOnUiThread { viewModel() }
        compose.setContent { ByhTheme { MainScreen(vm) } }
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Open Wi-Fi settings"))
        compose.onNodeWithText("Open Wi-Fi settings").assertIsDisplayed()
        compose.onNodeWithText("Shows").performClick()
        compose.onNodeWithText("Import").assertIsDisplayed()
    }

    @Test fun browseAndSearchWithoutADevice() {
        val sample = Show(
            22, "Garden lights",
            listOf(ShowCue(500, "RX2", 3, "Opening", true), ShowCue(2000, "RX2", 1, "Finale", true)),
            30.0, 1, receiverLabels = mapOf("RX2" to "Left"), plannedSlots = mapOf("RX2" to 8),
        )
        ShowStore(File(compose.activity.filesDir, "shows")).save(sample)
        val vm = compose.runOnUiThread { viewModel() }
        compose.setContent { ByhTheme { MainScreen(vm) } }
        compose.onNodeWithText("Connect a hub").assertIsDisplayed()
        compose.onNodeWithText("Shows").performClick()
        compose.waitUntil(5000) { vm.shows.value.isNotEmpty() }
        compose.onNodeWithText("Garden lights").assertIsDisplayed()
        compose.onNodeWithText("Load").assertDoesNotExist()
        compose.onNodeWithText("Garden lights").performClick()
        compose.onNodeWithText("Loadout").performClick()
        compose.waitUntil(5000) { compose.onAllNodesWithText("Inventory").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Receivers").performClick()
        compose.onNodeWithText("RX2 · Left").performClick()
        compose.waitUntil(5000) { compose.onAllNodesWithText("Finale").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("RX2 · Left").assertIsDisplayed()
        compose.onNode(hasSetTextAction()).performTextInput("finale")
        compose.waitUntil(5000) { compose.onAllNodesWithText("Opening").fetchSemanticsNodes().isEmpty() }
        compose.onNodeWithText("Finale").assertIsDisplayed()
        compose.onNodeWithContentDescription("Back").performClick()
        compose.onNodeWithText("Cue sheet").assertIsDisplayed()
        compose.onNodeWithText("Connect").performClick()
        compose.onNodeWithText("USB").performClick()
        compose.onNodeWithText("USB").assertIsDisplayed()
    }
}
