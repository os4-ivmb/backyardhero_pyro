package com.backyardhero.hub.ui.show

import com.backyardhero.hub.show.Show
import com.backyardhero.hub.show.ShowCue
import com.backyardhero.hub.show.ShowParseException
import com.backyardhero.hub.show.ShowParser
import com.backyardhero.hub.show.ShowStore
import com.backyardhero.hub.show.swapZone
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ShowReviewTest {
    @get:Rule val tmp = TemporaryFolder()

    private val export = """
        {"format":"byh-app-show","version":1,"id":8,"name":"Garden","durationSec":10,
         "showReceivers":[{"id":"RX4","kind":"native","label":"Left","cues":16}],
         "cues":[{"zone":"RX4","target":1,"timeMs":4000,"name":"Finale","kind":"native"},
                 {"zone":"7","target":3,"timeMs":1000,"kind":"bilusocn"},
                 {"zone":"RX4","target":6,"timeMs":2750,"name":"Blue","kind":"native","multiple":2,"type":"CAKE_200G"}]}
    """.trimIndent()

    @Test fun scheduleAndLoadoutAreIndependentAndSearchable() {
        val show = ShowParser.parse(export, "Fallback")
        val index = CueSheetIndex(show)
        assertEquals(listOf(1000L, 2750L, 4000L), show.cues.map { it.fireTimeMs })
        assertEquals("0:02.750", index.position(show.cues[1]))
        assertEquals("RX4 · Left", index.destination(show.cues[1]))
        assertEquals(listOf(1, 6), index.groups(true, "left").single().cues.map { it.target })
        assertEquals("2 assigned · 16 planned", index.groups(true, "RX4").single().detail)
        assertEquals(1, index.groups(false, "BLUE").single().cues.size)
        assertEquals("Zone 7", index.groups(true, "Zone 7").single().title)
        assertEquals(listOf(3, 6, 1), show.cues.map { it.target })
    }

    @Test fun rawSequenceShowsEmptyStepsAndUnassignedCuesWithoutMovingThem() {
        val row = """
            {"show_config":{"showType":"manual_sequence","steps":[{"id":"s2"},{"id":"s1"},{"id":"s3"}]},
             "show_receivers":"[{\"id\":\"RX9\",\"label\":\"Right\",\"cues\":8}]",
             "display_payload":[{"zone":"RX9","target":1,"stepId":"s1"},{"zone":"RX9","target":2,"stepId":"s2"},
                {"zone":"RX9","target":3,"stepId":"s2"},{"zone":"RX9","target":4}]}
        """.trimIndent()
        val show = ShowParser.parse(row, "Sequence")
        val groups = CueSheetIndex(show).groups(false, "")
        assertEquals("Right", show.receiverLabels["RX9"])
        assertEquals(listOf(2, 3), groups[0].cues.map { it.target })
        assertTrue(groups[2].cues.isEmpty())
        assertEquals("No step", groups[3].title)
        assertSame(show.groupedSteps(), show.groupedSteps())
        assertEquals(3, show.groupedSteps().size)
    }

    @Test fun cachedIndexesAreRebuiltForReceiverSwaps() {
        val show = ShowParser.parse(export, "Fallback")
        assertEquals(2, show.cuesFor("RX4").size)
        val (swapped, problem) = show.swapZone("RX4", "RX8")
        assertNull(problem)
        assertTrue(swapped.cuesFor("RX4").isEmpty())
        assertEquals(2, swapped.cuesFor("RX8").size)
        assertEquals(mapOf("RX8" to "Left"), swapped.receiverLabels)
        assertEquals(16, swapped.plannedSlots["RX8"])
        assertEquals(listOf("RX4"), show.receivers)
    }

    @Test fun diskRoundTripKeepsMetadataAndReusesUnchangedShows() {
        val dir = tmp.newFolder()
        val store = ShowStore(dir)
        val show = ShowParser.parse(export, "Fallback")
        store.save(show)
        val cloud = store.saveCloud(show, "test-cloud-id", "v1")
        assertSame(show, store.shows.value.single { it.cloudId == null })
        val changed = store.saveCloud(show, "test-cloud-id", "v2")
        assertNotEquals(cloud.id, changed.id)
        val reopened = ShowStore(dir).also { it.initialize() }
        assertEquals(setOf(show, changed), reopened.shows.value.toSet())
        reopened.delete(show)
        assertEquals(changed, reopened.shows.value.single())
        assertEquals(1, dir.listFiles()!!.size)
    }

    @Test fun legacyShowsRemainReadableButUnknownVersionsAndControlCharactersAreRejected() {
        val legacy = ShowParser.parse("""{"cues":[{"zone":"RX1","target":2,"t":123,"native":true}]}""", "Old")
        assertEquals(123L, legacy.cues.single().fireTimeMs)
        assertTrue(legacy.receiverLabels.isEmpty())
        assertThrows(ShowParseException::class.java) { ShowParser.parse(export.replace("\"version\":1", "\"version\":9"), "New") }
        assertThrows(ShowParseException::class.java) { ShowParser.parse(export.replace("RX4", "RX4\\ninvalid"), "Broken") }
    }

    @Test fun brokenAppCueCannotSilentlyChangeTheImportedPlan() {
        for (broken in listOf(
            export.replace("\"timeMs\":1000,", ""),
            export.replace("\"target\":6", "\"target\":0"),
            export.replace("\"target\":6", "\"target\":2.5"),
            export.replace("\"native\"", "\"unknown\""),
        )) {
            assertThrows(ShowParseException::class.java) { ShowParser.parse(broken, "Broken") }
        }
    }

    @Test fun largeShowLookupsReuseReceiverListsAndFindTheNextCue() {
        val rows = List(64 * 128) { i -> ShowCue(i.toLong() * 500, "RX${i % 64}", i % 64 + 1, "", true) }
        val show = Show(1, "Large", rows, 4096.0, 1)
        val receivers = show.receivers
        val buckets = receivers.map(show::cuesFor)
        assertEquals(64, receivers.size)
        repeat(500) {
            assertSame(receivers, show.receivers)
            receivers.forEachIndexed { i, id -> assertSame(buckets[i], show.cuesFor(id)) }
            assertEquals(it + 1, show.nextCueIndex(it * 500L))
        }
    }
}
