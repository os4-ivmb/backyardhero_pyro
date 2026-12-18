package com.backyardhero.hub.ui.receivers

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.backyardhero.hub.AppViewModel
import com.backyardhero.hub.net.LinkState
import com.backyardhero.hub.proto.BscFire
import com.backyardhero.hub.session.ReceiverState
import com.backyardhero.hub.show.ShowCue
import com.backyardhero.hub.ui.theme.ByhColors

private enum class Filter { ALL, REVIEW, SHOW, OFFLINE, ZONES }

@Composable
fun ReceiversTab(vm: AppViewModel) {
    // The UI clock below samples telemetry twice per second, even in a large fleet.
    // The session still processes each packet as soon as it arrives.
    val receivers by vm.displayedReceivers.collectAsStateWithLifecycle()
    val registered by vm.session.registered.collectAsStateWithLifecycle()
    val zones by vm.session.bilusocn.collectAsStateWithLifecycle()
    val state by vm.session.show.collectAsStateWithLifecycle()
    val link by vm.client.state.collectAsStateWithLifecycle()
    val now by vm.now.collectAsStateWithLifecycle()
    var adding by rememberSaveable { mutableStateOf(false) }
    var searching by rememberSaveable { mutableStateOf(false) }
    var query by rememberSaveable { mutableStateOf("") }
    val show = state.show
    var filter by rememberSaveable(show?.storeKey) { mutableStateOf(Filter.ALL) }
    val grid = rememberLazyGridState()

    // The cue index and ID order survive telemetry packets and clock ticks.
    val assignments = remember(show) {
        show?.cues.orEmpty().groupBy { cue ->
            if (cue.native) cue.zone else "zone:${cue.zone.toIntOrNull()}"
        }.mapValues { (_, cues) -> cues.groupBy(ShowCue::target) }
    }
    val idents = remember(registered, receivers.keys, show) {
        (registered + receivers.keys + show?.receivers.orEmpty()).sortedWith(identOrder)
    }
    val zoneList = remember(zones, show) { (zones + show?.bilusocnZones.orEmpty()).sorted() }
    val zoneWarnings = remember(zoneList, assignments) {
        zoneList.filter { zone ->
            zone !in BscFire.ZONE_MIN..BscFire.ZONE_MAX ||
                assignments["zone:$zone"]?.keys?.any { it > BscFire.CUES } == true
        }.toSet()
    }
    val linked = link is LinkState.Connected
    val health = remember(idents, receivers, registered, assignments, show, linked, now) {
        idents.associateWith { id ->
            val targets = assignments[id].orEmpty().keys
            (receivers[id] ?: ReceiverState(id)).health(
                now, linked, id in registered, targets, show?.plannedSlots?.get(id)?.takeIf { targets.isNotEmpty() },
            )
        }
    }
    val hasDevices = idents.isNotEmpty() || zoneList.isNotEmpty()
    val needle = query.trim()
    val labels = show?.receiverLabels.orEmpty()
    val visible = idents.filter { id ->
        val h = health.getValue(id)
        when (filter) {
            Filter.ALL -> true
            Filter.REVIEW -> h.needsAttention
            Filter.SHOW -> h.assigned > 0
            Filter.OFFLINE -> !h.online
            Filter.ZONES -> false
        } && (needle.isEmpty() || id.contains(needle, true) || labels[id]?.contains(needle, true) == true)
    }
    val visibleZones = zoneList.filter { zone ->
        when (filter) {
            Filter.ALL, Filter.ZONES -> true
            Filter.SHOW -> "zone:$zone" in assignments
            Filter.REVIEW -> zone in zoneWarnings
            Filter.OFFLINE -> false
        } && (needle.isEmpty() || "Zone $zone".contains(needle, true) || labels[zone.toString()]?.contains(needle, true) == true)
    }
    val expand = idents.size + zoneList.size <= 2

    Column(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
        Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            if (searching) {
                val focus = remember { FocusRequester() }
                OutlinedTextField(
                    value = query,
                    onValueChange = { query = it; grid.requestScrollToItem(0) },
                    modifier = Modifier.fillMaxWidth().focusRequester(focus),
                    placeholder = { Text("ID, label or zone") },
                    singleLine = true,
                    trailingIcon = {
                        IconButton(onClick = { searching = false; query = ""; grid.requestScrollToItem(0) }) {
                            Icon(Icons.Filled.Close, "Close search")
                        }
                    },
                )
                LaunchedEffect(Unit) { focus.requestFocus() }
            } else {
                Text("Receivers", fontSize = 20.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                if (hasDevices) {
                    IconButton(onClick = { searching = true }) {
                        Icon(Icons.Filled.Search, "Search receivers")
                    }
                }
                Button(onClick = { adding = true }) {
                    Icon(Icons.Filled.Add, null)
                    Spacer(Modifier.width(4.dp))
                    Text("Add")
                }
            }
        }
        LazyVerticalGrid(
            columns = GridCells.Adaptive(300.dp),
            state = grid,
            contentPadding = PaddingValues(bottom = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item(span = { GridItemSpan(maxLineSpan) }) {
                if (!hasDevices) {
                    Text(
                        "Add a receiver or a 433 MHz zone. Loading a show adds the devices it uses automatically.",
                        color = ByhColors.TextDim,
                    )
                } else {
                    FleetHeader(health, receivers, zoneList.size, zoneWarnings.size, show?.name, filter) {
                        filter = it
                        grid.requestScrollToItem(0)
                    }
                }
            }
            if (hasDevices && visible.isEmpty() && visibleZones.isEmpty()) {
                item(span = { GridItemSpan(maxLineSpan) }) {
                    Column {
                        Text("No matching devices", color = ByhColors.TextDim)
                        TextButton(onClick = { filter = Filter.ALL; searching = false; query = "" }) {
                            Text("Clear filters")
                        }
                    }
                }
            }
            items(visible, key = { "rx:$it" }, contentType = { "receiver" }) { id ->
                ReceiverCard(
                    receiver = receivers[id] ?: remember(id) { ReceiverState(id) },
                    health = health.getValue(id), label = labels[id],
                    ageSeconds = receivers[id]?.ageMs(now)?.coerceAtLeast(0)?.div(1_000),
                    assignments = assignments[id].orEmpty(), show = show,
                    expandInitially = expand,
                    onRefresh = if (linked) ({ vm.session.refreshReceiverConfig(id) }) else null,
                    onRemove = { vm.session.removeReceiver(id) },
                    onRegister = { vm.session.addReceivers(listOf(id)) },
                )
            }
            items(visibleZones, key = { "zone:$it" }, contentType = { "zone" }) { zone ->
                ZoneCard(
                    zone = zone, label = labels[zone.toString()],
                    assignments = assignments["zone:$zone"].orEmpty(), show = show,
                    expandInitially = expand,
                    onRemove = { vm.session.removeBilusocn(zone) },
                )
            }
        }
    }

    if (adding) AddReceiversDialog(
        onDismiss = { adding = false },
        onAddNative = { vm.session.addReceivers(it); adding = false },
        onAddBilusocn = { vm.session.addBilusocn(listOf(it)); adding = false },
    )
}

internal val Freshness.color get() = when (this) {
    Freshness.FRESH -> ByhColors.Ok
    Freshness.AGING -> ByhColors.Warn
    Freshness.OFFLINE -> ByhColors.Danger
    Freshness.UNKNOWN -> ByhColors.TextDim
}

@Composable
private fun FleetHeader(
    health: Map<String, ReceiverHealth>,
    receivers: Map<String, ReceiverState>,
    zones: Int,
    zoneWarnings: Int,
    showName: String?,
    filter: Filter,
    onSelect: (Filter) -> Unit,
) {
    val online = health.values.count { it.online }
    val weakest = health.keys.asSequence().filter { health.getValue(it).online }
        .mapNotNull { id -> receivers[id]?.successPct?.let { id to it } }.minByOrNull { it.second }
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(
            buildString {
                if (health.isNotEmpty()) append("$online of ${health.size} online")
                if (zones > 0) {
                    if (isNotEmpty()) append("  ·  ")
                    append("$zones on 433 MHz")
                }
                if (weakest != null) append("  ·  Lowest link ${weakest.first} ${weakest.second}%")
            },
            fontSize = 13.sp, color = ByhColors.TextDim,
        )
        if (health.isNotEmpty()) {
            Canvas(Modifier.fillMaxWidth().height(5.dp)) {
                val width = size.width / health.size
                val gap = minOf(2.dp.toPx(), width / 4)
                health.values.forEachIndexed { index, receiver ->
                    drawRect(receiver.freshness.color, Offset(index * width, 0f), Size(width - gap, size.height))
                }
            }
        }
        if (showName != null) {
            val total = health.values.sumOf { it.assigned }
            val connected = health.values.sumOf { it.connected }
            Text(
                if (total > 0) "$showName · $connected/$total assigned receiver outputs connected"
                else "$showName · Transmit only",
                fontSize = 13.sp, color = if (connected < total) ByhColors.Warn else ByhColors.Text,
            )
        }
        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for (choice in Filter.entries) {
                val label = when (choice) {
                    Filter.ALL -> "All ${health.size + zones}"
                    Filter.REVIEW -> "Review ${health.values.count { it.needsAttention } + zoneWarnings}"
                    Filter.SHOW -> if (showName != null || choice == filter) "In show" else continue
                    Filter.OFFLINE -> "Offline ${health.size - online}"
                    Filter.ZONES -> if (zones > 0 || choice == filter) "433 MHz" else continue
                }
                FilterChip(selected = filter == choice, onClick = { onSelect(choice) }, label = { Text(label) })
            }
        }
    }
}
