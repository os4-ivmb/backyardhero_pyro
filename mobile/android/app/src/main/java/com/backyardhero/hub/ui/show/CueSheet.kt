package com.backyardhero.hub.ui.show

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.backyardhero.hub.AppViewModel
import com.backyardhero.hub.show.Show
import com.backyardhero.hub.show.ShowCue
import com.backyardhero.hub.show.StepFireMode
import com.backyardhero.hub.ui.clock
import com.backyardhero.hub.ui.theme.ByhColors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Display-only order. The sequence and loadout views never mutate a show's cue list. */
internal data class SheetGroup(val title: String, val detail: String, val cues: List<ShowCue>)

internal class CueSheetIndex(private val show: Show) {
    private val stepNumbers = show.steps.mapIndexed { i, step -> step.id to i + 1 }.toMap()

    fun destination(cue: ShowCue): String {
        val id = if (cue.native) cue.zone else "Zone ${cue.zone}"
        return show.receiverLabels[cue.zone]?.takeIf { it != id }?.let { "$id · $it" } ?: id
    }

    fun position(cue: ShowCue): String = if (show.isSequence) {
        stepNumbers[cue.stepId]?.let { "Step $it" } ?: "No step"
    } else {
        "${clock(cue.fireTimeMs)}.${(cue.fireTimeMs % 1000).toString().padStart(3, '0')}"
    }

    private val schedule = if (show.isSequence) {
        val groups = show.groupedSteps().mapIndexed { i, (step, cues) ->
            val mode = if (step.fireMode == StepFireMode.STAGGERED) "${step.intervalMs} ms apart" else "Together"
            SheetGroup("Step ${i + 1}", "$mode · ${cues.size} cues", cues)
        }
        val unassigned = show.cues.filter { it.stepId !in stepNumbers }
        if (unassigned.isEmpty()) groups else groups + SheetGroup("No step", "Skipped in this sequence", unassigned)
    } else {
        listOf(SheetGroup("", "", show.cues))
    }
    private val loadout = show.cues.groupBy { it.zone }.values.map { rows ->
        val first = rows.first()
        val assigned = rows.distinctBy { it.target }.size
        val slots = show.plannedSlots[first.zone]
        val count = if (slots == null) "$assigned assigned" else "$assigned assigned · $slots planned"
        val radio = if (first.native) "" else " · 433 MHz"
        SheetGroup(destination(first), "$count$radio", rows.sortedBy { it.target })
    }

    fun groups(byReceiver: Boolean, query: String): List<SheetGroup> {
        val source = if (byReceiver) loadout else schedule
        val term = query.trim()
        if (term.isEmpty()) return source
        return source.mapNotNull { group ->
            if (group.title.contains(term, true)) return@mapNotNull group
            val rows = group.cues.filter {
                it.name.contains(term, true) || it.zone.contains(term, true) ||
                    show.receiverLabels[it.zone]?.contains(term, true) == true ||
                    it.target.toString() == term || (show.isSequence && position(it).contains(term, true))
            }
            if (rows.isEmpty()) null else group.copy(cues = rows, detail = "${rows.size} matching cues")
        }
    }
}

@Composable
fun CueSheet(show: Show, initialLoadout: Boolean = false, vm: AppViewModel? = null, onBack: () -> Unit) {
    BackHandler(onBack = onBack)
    var loadout by rememberSaveable(show.storeKey) { mutableStateOf(initialLoadout) }
    var query by rememberSaveable(show.storeKey) { mutableStateOf("") }
    var index by remember(show) { mutableStateOf<CueSheetIndex?>(null) }
    LaunchedEffect(show) {
        index = withContext(Dispatchers.Default) { CueSheetIndex(show) }
    }
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(end = 12.dp, top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") }
            Column {
                Text(show.name, fontSize = 19.sp, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(show.overview(), color = ByhColors.TextDim, fontSize = 13.sp)
            }
        }
        Row(Modifier.padding(horizontal = 16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            FilterChip(!loadout, { loadout = false }, { Text(if (show.isSequence) "Steps" else "Timeline") })
            FilterChip(loadout, { loadout = true }, { Text("Loadout") })
        }
        val sheet = index
        if (sheet == null) {
            CircularProgressIndicator(Modifier.padding(16.dp))
        } else if (loadout) {
            ShowLoadout(show, sheet, vm)
        } else key(loadout) {
            val list = rememberLazyListState()
            var folded by remember { mutableStateOf(emptySet<Int>()) }
            var groups by remember(sheet) { mutableStateOf(sheet.groups(false, "")) }
            LaunchedEffect(query, sheet) {
                groups = withContext(Dispatchers.Default) { sheet.groups(false, query) }
                folded = emptySet()
                if (query.isNotBlank()) list.scrollToItem(0)
            }
            LazyColumn(Modifier.fillMaxSize(), state = list, contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp)) {
                item(key = "search") {
                    ShowSearch(query, { query = it }, "Item, cue or receiver")
                }
                if (groups.isEmpty()) item { Text("No matching cues", Modifier.padding(top = 16.dp), color = ByhColors.TextDim) }
                groups.forEachIndexed { i, group ->
                    if (group.title.isNotEmpty()) {
                        item(key = "heading-$i", contentType = "heading") {
                            Row(
                                Modifier.fillMaxWidth().padding(top = 12.dp)
                                    .background(ByhColors.SurfaceHigh, RoundedCornerShape(10.dp))
                                    .clickable { folded = if (i in folded) folded - i else folded + i }
                                    .padding(12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(group.title, fontWeight = FontWeight.SemiBold)
                                    Text(group.detail, fontSize = 13.sp, color = ByhColors.TextDim)
                                }
                                if (i in folded) Icon(Icons.Filled.ExpandMore, "Expand")
                                else Icon(Icons.Filled.ExpandLess, "Collapse")
                            }
                        }
                    }
                    if (i !in folded) {
                        itemsIndexed(group.cues, key = { n, _ -> "cue-$i-$n" }, contentType = { _, _ -> "cue" }) { _, cue ->
                            CueRow(cue, sheet)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun CueRow(cue: ShowCue, sheet: CueSheetIndex) {
    Row(Modifier.fillMaxWidth().padding(vertical = 12.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(
            sheet.position(cue),
            fontFamily = FontFamily.Monospace, color = ByhColors.Accent, fontSize = 14.sp,
        )
        Column(Modifier.weight(1f)) {
            Text(cue.name.ifBlank { "Unnamed cue" }, fontWeight = FontWeight.Medium)
            Text(
                buildString {
                    append("${sheet.destination(cue)} · Cue ${cue.target}")
                    cue.itemType?.let { append(" · ${it.replace('_', ' ')}") }
                    if (cue.multiple > 1) append(" · ×${cue.multiple}")
                },
                color = ByhColors.TextDim, fontSize = 13.sp,
            )
        }
    }
    HorizontalDivider(color = ByhColors.Outline)
}
