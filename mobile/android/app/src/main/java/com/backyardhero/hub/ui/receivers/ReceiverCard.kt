package com.backyardhero.hub.ui.receivers

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.backyardhero.hub.proto.BscFire
import com.backyardhero.hub.session.ReceiverState
import com.backyardhero.hub.show.Show
import com.backyardhero.hub.show.ShowCue
import com.backyardhero.hub.ui.clock
import com.backyardhero.hub.ui.common.ContinuityGrid
import com.backyardhero.hub.ui.theme.ByhColors

@Composable
internal fun ReceiverCard(
    receiver: ReceiverState,
    health: ReceiverHealth,
    ageSeconds: Long?,
    label: String?,
    assignments: Map<Int, List<ShowCue>>,
    show: Show?,
    expandInitially: Boolean,
    onRefresh: (() -> Unit)?,
    onRegister: () -> Unit,
    onRemove: () -> Unit,
) {
    val status = when (health.freshness) {
        Freshness.UNKNOWN -> "No contact"
        Freshness.OFFLINE -> "Offline · last seen ${ageSeconds}s ago"
        Freshness.AGING -> "Online · ${ageSeconds}s ago"
        Freshness.FRESH -> "Online"
    }
    val live = receiver.takeIf { health.online }
    val count = health.capacity
    val warnings = remember(health) {
        buildList {
            if (!health.registered) add("Not registered")
            if (health.lowBattery) add("Low battery")
            if (health.weakLink) add("Weak link")
            if (count == 0) add("No cue boards detected")
            if (health.shortfall) add("${health.planned} planned, $count available")
            if (health.unavailable > 0) add("${health.unavailable} assigned beyond capacity")
            if (health.open > 0) add("${health.open} assigned open")
            if (health.unknown > 0) add("${health.unknown} assigned unverified")
            if (count == null && health.assigned > 0) add("Capacity unknown")
        }.joinToString(" · ")
    }

    DeviceCard(
        id = receiver.ident, label = label, color = health.freshness.color,
        status = status, onRemove = onRemove, inShow = assignments.isNotEmpty(),
        onRefresh = onRefresh, onRegister = if (health.registered) null else onRegister,
        native = true,
    ) {
        if (live != null) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Metric("Battery", live.batteryPct?.let { "$it%" }, Modifier.weight(1f), health.lowBattery)
                Metric("Link", live.successPct?.let { "$it%" }, Modifier.weight(1f), health.weakLink)
                Metric("Latency", live.latencyMs?.let { "$it ms" }, Modifier.weight(1f))
            }
        }
        if (warnings.isNotEmpty()) Text(warnings, color = ByhColors.Warn, fontSize = 13.sp)

        val connected = remember(live, count) {
            if (live?.continuity != null && count != null && count > 0) {
                (1..count.coerceAtMost(128)).count { live.hasContinuity(it) == true }
            } else null
        }
        val summary = when {
            connected != null -> "$connected/$count connected"
            count == null -> "Cues & details"
            else -> "$count cues"
        }
        CueDetails(
            receiver.ident, summary, assignments, show, expandInitially,
            count = count ?: maxOf(health.planned ?: 16, assignments.keys.maxOrNull() ?: 0).coerceAtMost(128),
            live = live,
        ) {
            if (count == null) {
                val plan = health.planned?.let { "$it planned" } ?: "Preview only"
                Text("$plan · Hardware count unknown", color = ByhColors.TextDim, fontSize = 13.sp)
            }
            Text(
                buildString {
                    append("Firmware ${receiver.fw?.let { "v$it" } ?: "—"}")
                    append(" · Board ${receiver.boardVersion?.let { "v$it" } ?: "—"}")
                    append(" · ${receiver.numBoards ?: "—"} modules")
                    receiver.fireDurationMs?.let { append(" · $it ms pulse") }
                    receiver.node?.let { append(" · Node $it") }
                    live?.retryAvgX10?.let { append(" · ${it / 10f} retries/frame") }
                    if (live?.paused == true) append(" · Paused")
                    else if (live?.playing == true) append(" · Playing")
                },
                color = ByhColors.TextDim, fontSize = 13.sp,
            )
        }
    }
}

@Composable
private fun Metric(label: String, value: String?, modifier: Modifier, alert: Boolean = false) {
    Column(modifier) {
        Text(label, color = ByhColors.TextDim, fontSize = 12.sp)
        Text(value ?: "—", color = if (alert) ByhColors.Danger else ByhColors.Text, fontWeight = FontWeight.Medium)
    }
}

@Composable
internal fun ZoneCard(
    zone: Int,
    label: String?,
    assignments: Map<Int, List<ShowCue>>,
    show: Show?,
    expandInitially: Boolean,
    onRemove: () -> Unit,
) {
    DeviceCard(
        id = "Zone $zone", label = label, color = ByhColors.Accent, status = "433 MHz · Transmit only",
        onRemove = onRemove, inShow = assignments.isNotEmpty(), native = false,
    ) {
        if (zone !in BscFire.ZONE_MIN..BscFire.ZONE_MAX) {
            Text("Unsupported zone · Range ${BscFire.ZONE_MIN}–${BscFire.ZONE_MAX}", color = ByhColors.Warn)
        }
        if (assignments.keys.any { it > BscFire.CUES }) {
            Text("Show uses cues beyond ${BscFire.CUES}", fontSize = 13.sp, color = ByhColors.Warn)
        }
        CueDetails(
            "Zone $zone", "${BscFire.CUES} cues", assignments, show, expandInitially,
            count = BscFire.CUES, transmitOnly = true,
        )
    }
}

@Composable
private fun DeviceCard(
    id: String,
    label: String?,
    color: Color,
    status: String,
    native: Boolean,
    inShow: Boolean,
    onRemove: () -> Unit,
    onRefresh: (() -> Unit)? = null,
    onRegister: (() -> Unit)? = null,
    content: @Composable () -> Unit,
) {
    var menu by remember { mutableStateOf(false) }
    var confirmRemove by remember { mutableStateOf(false) }
    val shape = RoundedCornerShape(14.dp)
    Column(
        Modifier.fillMaxWidth().background(ByhColors.Surface, shape)
            .border(1.dp, ByhColors.Outline, shape).padding(horizontal = 14.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(10.dp).background(color, CircleShape))
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)) {
                Text(if (label == null || label == id) id else "$id · $label", fontWeight = FontWeight.SemiBold)
                Text(status, color = ByhColors.TextDim, fontSize = 13.sp)
            }
            Box {
                IconButton(onClick = { menu = true }) {
                    Icon(Icons.Filled.MoreVert, "$id actions", tint = ByhColors.TextDim)
                }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    if (native) DropdownMenuItem(
                        text = { Text("Refresh config") }, enabled = onRefresh != null,
                        onClick = { menu = false; onRefresh?.invoke() },
                    )
                    if (onRegister != null) {
                        DropdownMenuItem(text = { Text("Keep in list") }, onClick = { menu = false; onRegister() })
                    } else {
                        DropdownMenuItem(
                            text = { Text(if (inShow) "Unload show to remove" else "Remove") }, enabled = !inShow,
                            onClick = { menu = false; confirmRemove = true },
                        )
                    }
                }
            }
        }
        content()
    }
    if (confirmRemove && !inShow) AlertDialog(
        onDismissRequest = { confirmRemove = false },
        title = { Text("Remove $id?") },
        text = { Text("This removes $id from this phone’s list. Saved shows keep their assignments.") },
        confirmButton = {
            TextButton(onClick = { confirmRemove = false; onRemove() }) { Text("Remove", color = ByhColors.Danger) }
        },
        dismissButton = { TextButton(onClick = { confirmRemove = false }) { Text("Cancel") } },
    )
}

@Composable
private fun CueDetails(
    id: String,
    summary: String,
    assignments: Map<Int, List<ShowCue>>,
    show: Show?,
    expandInitially: Boolean,
    count: Int,
    live: ReceiverState? = null,
    transmitOnly: Boolean = false,
    diagnostics: @Composable () -> Unit = {},
) {
    var open by rememberSaveable { mutableStateOf(expandInitially) }
    var selected by remember(show) { mutableStateOf<Int?>(null) }
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp)
            .semantics { stateDescription = if (open) "Expanded" else "Collapsed" }
            .clickable(role = Role.Button) { open = !open },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        val suffix = if (assignments.isEmpty()) "" else " · ${assignments.size} in show"
        Text(summary + suffix, color = ByhColors.Accent, fontSize = 14.sp, modifier = Modifier.weight(1f))
        Icon(if (open) Icons.Filled.ExpandLess else Icons.Filled.ExpandMore, null, tint = ByhColors.Accent)
    }
    if (!open) return
    diagnostics()
    if (assignments.keys.any { it <= count }) {
        Text("Tap an outlined cue to view its assignment", color = ByhColors.Purple, fontSize = 13.sp)
    }
    ContinuityGrid(count, live, transmitOnly, assignments.keys) { selected = it }

    val target = selected ?: return
    if (show == null) return
    AlertDialog(
        onDismissRequest = { selected = null },
        title = { Text("$id · Cue $target") },
        text = {
            LazyColumn(Modifier.fillMaxWidth().heightIn(max = 300.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                items(assignments[target].orEmpty()) { cue ->
                    val position = if (show.isSequence) {
                        val step = show.steps.indexOfFirst { it.id == cue.stepId }
                        if (step < 0) "Step unknown" else "Step ${step + 1}"
                    } else "${clock(cue.fireTimeMs)}.${(cue.fireTimeMs % 1000).toString().padStart(3, '0')}"
                    val name = cue.name.ifBlank { cue.itemType ?: "Unnamed item" }
                    Text("$position · $name" + if (cue.multiple > 1) " ×${cue.multiple}" else "")
                }
            }
        },
        confirmButton = { TextButton(onClick = { selected = null }) { Text("Close") } },
    )
}
