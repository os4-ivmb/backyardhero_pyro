package com.backyardhero.hub.ui.show

import androidx.activity.ComponentActivity
import androidx.compose.material3.Surface
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import com.backyardhero.hub.show.*
import com.backyardhero.hub.ui.ComposeTestApplication
import com.backyardhero.hub.ui.theme.ByhTheme
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(application = ComposeTestApplication::class, sdk = [35], qualifiers = "w360dp-h780dp-mdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class LoadoutTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private val show = ShowParser.parse("""
      {"format":"byh-app-show","version":1,"id":17,"name":"Garden",
       "showReceivers":[{"id":"RX2","label":"Left","cues":8}],
       "cues":[{"zone":"RX2","target":4,"name":"East","timeMs":100,"type":"RACK_SHELLS","detail":"F1 · A1"},
               {"zone":"RX2","target":4,"name":"Cascade","timeMs":200}],
       "loadout":{"inventory":[{"name":"Stars","qty":1,"detail":"K1 · Shells"}],
         "kits":[{"id":"4","name":"Stars","code":"K1","shells":[{"number":3,"description":"Blue","qty":1}]}],
         "racks":[{"name":"East","cols":4,"rows":1,"cells":[{"pos":"0_0","kit":"4","number":3}],
           "links":[{"code":"F1","positions":["0_0"],"zone":"RX2","target":4,"title":"Green"}]}]}}
    """.trimIndent(), "Sample")

    @Test fun cloudPayloadUsesAssignedCellsAndKitMetadata() {
        val raw = ShowParser.parse("""
            {"name":"Local copy","display_payload":[
              {"zone":"RX3","target":2,"type":"RACK_SHELLS","name":"Rack","rackId":"a","rackCells":["0_0","0_1"],
               "fireableItem":{"type":"fused","fuseId":"f","cellData":[{"shellId":"kit","shellNumber":4},{"shellId":"kit","shellNumber":4}]}},
              {"zone":"RX3","target":3,"itemId":"kit","name":"Stars","type":"AERIAL_SHELL","shellNumber":4,"multiple":2}],
             "inventory":[{"id":"kit","name":"Stars","metadata":{"pack_shell_data":{"shells":[{"number":4,"description":"Blue"}]}}},
                          {"id":"cord","name":"Green","color":"#77ff77"}],
             "racks":[{"id":"a","name":"Rack","x_rows":4,"y_rows":2,"x_spacing":2,"y_spacing":3,
                 "fuses":{"f":{"type":"cord","leadIn":1}},"cells":{"0_0":{"shellId":"kit","shellNumber":4},
                 "0_1":{"shellId":"kit","shellNumber":4},"1_1":{"shellId":"kit","shellNumber":1}}}]}
        """.trimIndent(), "Cloud")
        val plan = Loadout(raw)
        assertEquals(4, plan.inventory.single { it.title == "Stars" }.qty)
        assertEquals("Blue", plan.kits.single().shells.single().note)
        assertEquals(4, plan.racks.single().cols)
        assertEquals(2, plan.racks.single().grid.size)
        val captions = plan.racks.single().captions()
        assertEquals(setOf(0, 1), captions.keys)
        assertEquals(captions[0]!!.single().single().link.pick.key, captions[1]!!.single().single().link.pick.key)
        assertEquals("RX3:2 · Green · 5.00 in", plan.racks.single().links.single().pick.title)
        assertEquals("Rack · A1 → A2", raw.cues.first().detail)
    }

    @Test fun offlinePlanKeepsDetailsGroupsPositionsAndFollowsReceiverChanges() {
        val store = ShowStore(compose.activity.filesDir.resolve("shows"))
        store.save(show)
        val copy = ShowStore(compose.activity.filesDir.resolve("shows")).also { it.initialize() }.shows.value.single()
        assertEquals(show, copy)
        val plan = Loadout(copy)
        assertEquals(listOf(1, 3, 1), plan.stages.map { it.size })
        assertEquals(2, plan.receivers.single().outputs.single().items.size)
        assertEquals("RX2:4", plan.racks.single().links.single().address)
        val changed = Loadout(copy.swapZone("RX2", "RX7").first)
        assertEquals("RX7:4", changed.racks.single().links.single().address)
        assertEquals("RX7", changed.receivers.single().zone)
    }

    @Test fun helpersUseSharedKeysWithoutSendingTheSchedule() {
        val data = Loadout(show)
        val shared = HelperLoadout(data)
        val checked = data.stages.flatten().toSet()
        val payload = shared.create(show, checked, "skyblue", 3, 2)
        val keys = payload.getValue("checked").jsonArray.map { it.jsonPrimitive.content }
        assertEquals(setOf("i0", "k0/0", "r0/0_0", "r0/l0", "c0/0"), keys.toSet())
        assertEquals(checked, shared.toLocal(keys))
        assertEquals(setOf("cRX2/4"), shared.toLocal(listOf("c0/0")))
        val view = payload.getValue("plan").jsonObject
        assertEquals(2, view.rows("receivers").single().rows("cues").single().rows("items").size)
        assertFalse(view.toString().contains("timeMs"))
        assertFalse(view.toString().contains("password"))
        val legacy = show.copy(loadout = null)
        val basic = HelperLoadout(Loadout(legacy)).create(legacy, emptySet(), "skyblue", 3, 2)
        assertTrue(basic.getValue("plan").jsonObject.rows("inventory").isNotEmpty())
    }

    @Test fun stageRollupsIncludeEveryTaskAndReopenOnUndo() {
        compose.setContent { ByhTheme { Surface { CueSheet(show, true) {} } } }
        compose.waitUntil(5000) { compose.onAllNodesWithText("Inventory").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Stars").performClick()
        compose.onNodeWithText("Racks").performClick()
        compose.onNodeWithText("Blue").performClick()
        compose.onNodeWithText("East").performClick()
        val cell = compose.onNodeWithContentDescription("A1 unloaded")
        cell.performClick()
        compose.mainClock.advanceTimeBy(500)
        compose.onNodeWithText("Mark loaded").assertIsDisplayed()
        compose.onNodeWithText("Close").performClick()
        cell.performTouchInput { doubleClick() }
        compose.onNodeWithContentDescription("A1 loaded").assertIsDisplayed()
        compose.onNodeWithText("RX2:4 · Green").performClick()
        compose.onNodeWithText("3/3").assertIsDisplayed()
        compose.onNodeWithContentDescription("A1 loaded").performTouchInput { advanceEventTime(400); doubleClick() }
        compose.onNodeWithText("2/3").assertIsDisplayed()
        compose.onNodeWithText("Receivers").performClick()
        compose.onNodeWithText("RX2 · Left").performClick()
        compose.onNodeWithText("Cascade").performTouchInput { doubleClick() }
        compose.onNodeWithContentDescription("Cue 4").assertIsOn()
        compose.onNodeWithText("Cascade").performTouchInput { advanceEventTime(400); doubleClick() }
        compose.onNodeWithContentDescription("Cue 4").assertIsOff()
        compose.onNodeWithText("Timeline").performClick()
        compose.onNodeWithText("Loadout").performClick()
        compose.waitUntil(5000) { compose.onAllNodesWithText("1/1").fetchSemanticsNodes().isNotEmpty() }
    }
}
