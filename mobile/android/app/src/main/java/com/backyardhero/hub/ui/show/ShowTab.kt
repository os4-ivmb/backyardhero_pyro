package com.backyardhero.hub.ui.show

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.backyardhero.hub.AppViewModel
import com.backyardhero.hub.net.LinkState
import com.backyardhero.hub.session.ShowPhase
import com.backyardhero.hub.session.ShowState
import com.backyardhero.hub.show.Show
import com.backyardhero.hub.show.ShowCue
import com.backyardhero.hub.show.StepFireMode
import com.backyardhero.hub.ui.clock
import com.backyardhero.hub.ui.common.VirtualSwitchPanel
import com.backyardhero.hub.ui.theme.ByhColors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOn

@Composable
fun ShowTab(vm: AppViewModel, onOpenCues: (Show) -> Unit) {
    val state by vm.session.show.collectAsStateWithLifecycle()
    val show = state.show ?: return
    val switches by vm.session.switches.collectAsStateWithLifecycle()
    val link by vm.client.state.collectAsStateWithLifecycle()
    val blocked = remember(state, switches, link) {
        if (show.isSequence) vm.session.sequenceBlockedReason() else vm.session.startBlockedReason()
    }

    // A switch or hardware button can change the show while a dialog is open.
    var confirming by remember(show, state.phase, link) { mutableStateOf(false) }
    var replacing by remember(show, state.phase, state.sequenceIndex, state.sequenceFiring, link) {
        mutableStateOf<String?>(null)
    }
    val live = state.isLive || state.sequenceFiring
    val connected = link is LinkState.Connected
    val canSwap = connected && !live && state.phase != ShowPhase.LOADING
    val checks = remember(vm, show) {
        val plan = ShowChecks(show)
        // Sample the latest reports on the UI clock, not once per incoming radio packet.
        combine(vm.now, vm.client.state) { now, connection ->
            plan.read(vm.session.receivers.value, now, connection is LinkState.Connected)
        }.distinctUntilChanged().flowOn(Dispatchers.Default)
    }.collectAsStateWithLifecycle(initialValue = emptyMap()).value

    Column(Modifier.fillMaxSize()) {
        LazyColumn(
            Modifier.weight(1f).fillMaxWidth(),
            state = key(show.storeKey, state.isLive, state.displayedStep()) { rememberLazyListState() },
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            item {
                Column(
                    Modifier.fillMaxWidth()
                        .background(ByhColors.Surface, RoundedCornerShape(14.dp))
                        .border(1.dp, if (live) ByhColors.Accent else ByhColors.Outline, RoundedCornerShape(14.dp))
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(
                                show.name, color = ByhColors.Text, fontWeight = FontWeight.SemiBold,
                                fontSize = 20.sp, maxLines = 2, overflow = TextOverflow.Ellipsis,
                            )
                            Detail(show.overview())
                        }
                        if (!live) TextButton(onClick = { onOpenCues(show) }) { Text("Cue sheet") }
                    }
                    if (!connected && live) {
                        Detail("Hub disconnected. Receiver status is unknown and controls may not reach the receivers.", ByhColors.Danger)
                    }
                    if (show.isSequence) {
                        StepHeading(show, state)
                    } else {
                        Timeline(vm, show, state, checks.values)
                    }
                    state.message?.let {
                        Detail(it, if (state.phase == ShowPhase.LOAD_ERROR) ByhColors.Danger else ByhColors.Text)
                    }
                    if (!live && !show.isSequence) {
                        TimelineActions(vm, show, state.phase, blocked, connected) { confirming = true }
                    }
                }
            }
            if (show.isSequence) {
                val steps = show.groupedSteps()
                val index = state.displayedStep()
                val current = steps.getOrNull(index)
                if (current != null) {
                    val (step, cues) = current
                    itemsIndexed(cues) { n, cue ->
                        val offset = if (step.fireMode == StepFireMode.STAGGERED) n * step.intervalMs.toLong() else null
                        StepCue(cue, offset, checks[cue.zone])
                    }
                }
                if (!state.sequenceFiring) {
                    item { StepActions(vm, index, index >= steps.size, blocked) }
                }
                steps.getOrNull(index + 1)?.second?.let { next ->
                    item {
                        val label = next.firstOrNull()?.let { cueLabel(it) } ?: "No cues"
                        val more = if (next.size > 1) " +${next.size - 1} more" else ""
                        Detail("Next step · $label$more")
                    }
                }
                if (connected && switches.known && switches.virtual == null) item { HardwareButton(vm, switches.armed) }
            }
            if (show.receivers.isNotEmpty()) {
                item { HealthSummary(show, state, checks.values) }
            }
            items(show.receivers, key = { "rx-$it" }) { ident ->
                val check = checks[ident]
                ReceiverRow(
                    label = show.labelFor(ident), count = show.cuesFor(ident).size,
                    check = check, sequence = show.isSequence, phase = state.phase, canSwap = canSwap,
                    onSwap = { replacing = ident },
                )
            }
            items(show.bilusocnZones, key = { "zone-$it" }) { zone ->
                ReceiverRow(
                    label = show.labelFor(zone.toString()), count = show.bilusocnCuesFor(zone).size,
                    check = null, sequence = show.isSequence, phase = state.phase, canSwap = canSwap, transmitOnly = true,
                    onSwap = { replacing = zone.toString() },
                )
            }
        }
        // Always reachable even during long steps or when scrolled into the receiver list.
        VirtualSwitchPanel(
            switches, vm.session::setVirtualSwitch, Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
        )
        if (live) LiveActions(vm, state, switches.armed)
    }

    if (confirming) StartDialog(vm, show, blocked, onDismiss = { confirming = false })
    if (canSwap) replacing?.let { from ->
        SwapDialog(show, from, onDismiss = { replacing = null }) { to ->
            vm.swapLoadedReceiver(from, to)
            replacing = null
        }
    }
}

@Composable
private fun Timeline(vm: AppViewModel, show: Show, state: ShowState, checks: Collection<ReceiverCheck>) {
    val phase = state.phase
    val tone = when (phase) {
        ShowPhase.LOAD_ERROR -> ByhColors.Danger
        ShowPhase.LOADING, ShowPhase.PAUSED -> ByhColors.Warn
        ShowPhase.LOADED, ShowPhase.COMPLETE -> ByhColors.Ok
        else -> ByhColors.Accent
    }
    val title = when (phase) {
        ShowPhase.IDLE -> "Idle"
        ShowPhase.LOADING -> "Loading · ${checks.count { it.loaded }}/${show.receivers.size}"
        ShowPhase.LOADED -> "Loaded"
        ShowPhase.LOAD_ERROR -> "Load failed"
        ShowPhase.STARTING -> if (show.receivers.isEmpty()) "Starting"
            else "Starting · ${checks.count { it.ready }}/${show.receivers.size} ready"
        ShowPhase.COUNTDOWN -> "Countdown"
        ShowPhase.RUNNING -> "Running"
        ShowPhase.PAUSED -> "Paused"
        ShowPhase.COMPLETE -> "Complete"
    }
    if (!state.isLive) {
        Text(title, color = tone, fontWeight = FontWeight.SemiBold, fontSize = 20.sp)
        Detail("Last cue at ${clock(show.lastCueMs)}")
        return
    }

    val now = if (phase == ShowPhase.PAUSED) 0L else vm.now.collectAsStateWithLifecycle().value
    val countdown = phase == ShowPhase.STARTING || phase == ShowPhase.COUNTDOWN
    val elapsed = state.elapsedMs(now)
    val time = if (countdown) {
        state.startAtMs?.let { "T−${((it - now).coerceAtLeast(0) + 999) / 1000}s" } ?: "—"
    } else clock(elapsed)
    Text(title, color = tone, fontWeight = FontWeight.SemiBold)
    Text(time, color = ByhColors.Text, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Bold, fontSize = 36.sp)
    if (!countdown) {
        LinearProgressIndicator(
            progress = { (elapsed.toFloat() / show.lastCueMs.coerceAtLeast(1)).coerceIn(0f, 1f) },
            modifier = Modifier.fillMaxWidth(), color = tone, trackColor = ByhColors.SurfaceHigh,
        )
    }
    // App exports carry scheduled instants, with no duration or confirmation of individual cues.
    val next = show.nextCueIndex(elapsed)
    Detail("Schedule · $next / ${show.cues.size} cues · Last at ${clock(show.lastCueMs)}")
    show.cues.getOrNull(next)?.let { cue ->
        val others = show.nextCueIndex(cue.fireTimeMs) - next - 1
        val more = if (others > 0) " +$others more" else ""
        Detail("Next at ${clock(cue.fireTimeMs)} · ${cueLabel(cue)}$more", ByhColors.Text)
    }
    if (show.bilusocnCues.isNotEmpty()) Detail("433 MHz cues use this phone. Keep the app open.", ByhColors.Warn)
}

@Composable
private fun TimelineActions(
    vm: AppViewModel,
    show: Show,
    phase: ShowPhase,
    blocked: String?,
    connected: Boolean,
    onStart: () -> Unit,
) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        when (phase) {
            ShowPhase.LOADED -> Button(
                onClick = onStart, enabled = blocked == null,
                colors = dangerColors(), modifier = Modifier.weight(1f),
            ) { Text("Start show") }
            ShowPhase.LOAD_ERROR, ShowPhase.COMPLETE ->
                Button(onClick = { vm.session.loadShow(show) }, enabled = connected, modifier = Modifier.weight(1f)) { Text("Load again") }
            else -> Unit
        }
        OutlinedButton(onClick = { vm.session.unloadShow() }) {
            Text(if (phase == ShowPhase.LOADING) "Cancel load" else "Unload")
        }
    }
    if (phase == ShowPhase.LOADED && blocked != null) Detail(blocked, ByhColors.Warn)
}

@Composable
private fun LiveActions(vm: AppViewModel, state: ShowState, armed: Boolean) {
    Row(
        Modifier.fillMaxWidth().background(ByhColors.Surface).padding(horizontal = 16.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        val button = Modifier.weight(1f).heightIn(min = 52.dp)
        if (state.sequenceFiring) {
            Button(onClick = { vm.session.cancelSequenceFire() }, modifier = button, colors = dangerColors()) {
                Text("Cancel remaining")
            }
            OutlinedButton(onClick = { vm.session.unloadShow() }, modifier = button) { Text("Unload") }
        } else {
            Button(onClick = { vm.session.stopShow() }, modifier = button, colors = dangerColors()) {
                Text(if (state.phase == ShowPhase.STARTING || state.phase == ShowPhase.COUNTDOWN) "Abort" else "Stop")
            }
            when (state.phase) {
                ShowPhase.RUNNING ->
                    OutlinedButton(onClick = { vm.session.pauseShow() }, modifier = button) { Text("Pause") }
                ShowPhase.PAUSED ->
                    OutlinedButton(onClick = { vm.session.resumeShow() }, enabled = armed, modifier = button) { Text("Resume") }
                else -> Unit
            }
        }
    }
}

@Composable
private fun StepHeading(show: Show, state: ShowState) {
    val groups = show.groupedSteps()
    val index = state.displayedStep()
    val current = groups.getOrNull(index)
    val label = when {
        current == null -> "End of sequence"
        state.sequenceFiring -> "Sending step ${index + 1} of ${groups.size}"
        else -> "Step ${index + 1} of ${groups.size}"
    }
    Text(label, color = ByhColors.Accent, fontSize = 22.sp, fontWeight = FontWeight.SemiBold)
    if (current != null) {
        val (step, cues) = current
        val mode = when {
            cues.isEmpty() -> "No cues in this step"
            cues.size == 1 -> "1 cue"
            step.fireMode == StepFireMode.STAGGERED -> "${cues.size} cues · ${step.intervalMs} ms apart"
            else -> "${cues.size} cues · Together"
        }
        Detail(mode)
    }
}

@Composable
private fun StepCue(cue: ShowCue, offsetMs: Long?, check: ReceiverCheck?) {
    val (status, color) = when {
        !cue.native -> "433 MHz" to ByhColors.TextDim
        check == null -> "Checking" to ByhColors.TextDim
        !check.online -> "Offline" to ByhColors.Danger
        cue.target in check.unavailable -> "Unavailable" to ByhColors.Danger
        cue.target in check.open -> "Open" to ByhColors.Warn
        cue.target in check.unknown -> "Unknown" to ByhColors.TextDim
        else -> "Connected" to ByhColors.Ok
    }
    Row(
        Modifier.fillMaxWidth().background(ByhColors.Surface, RoundedCornerShape(10.dp)).padding(12.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Column(Modifier.weight(1f)) {
            if (cue.name.isNotBlank()) Text(cue.name, color = ByhColors.Text, fontWeight = FontWeight.Medium)
            val offset = if (offsetMs != null) " · +$offsetMs ms" else ""
            Detail("${cue.destination()} · Cue ${cue.target}$offset")
        }
        Detail(status, color)
    }
}

@Composable
private fun StepActions(vm: AppViewModel, index: Int, done: Boolean, blocked: String?) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (!done) {
            Button(
                onClick = { vm.session.fireSequenceStep() }, enabled = blocked == null,
                colors = dangerColors(), modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp),
            ) { Text("Fire step ${index + 1}") }
            if (blocked != null) Detail(blocked, ByhColors.Warn)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            val padding = PaddingValues(horizontal = 8.dp, vertical = 8.dp)
            OutlinedButton(onClick = { vm.session.jogSequence(-1) }, enabled = index > 0, modifier = Modifier.weight(1f), contentPadding = padding) {
                Text("Previous")
            }
            OutlinedButton(onClick = { vm.session.jogSequence(1) }, enabled = !done, modifier = Modifier.weight(1f), contentPadding = padding) {
                Text("Next")
            }
            TextButton(onClick = { vm.session.unloadShow() }) { Text("Unload") }
        }
    }
}

@Composable
private fun HardwareButton(vm: AppViewModel, armed: Boolean) {
    val input by vm.session.stepInput.collectAsStateWithLifecycle()
    val listening by vm.session.stepListen.collectAsStateWithLifecycle()
    Column {
        when {
            listening -> {
                Text("Press a button on inputs 5–8", color = ByhColors.Accent)
                TextButton(onClick = { vm.session.cancelStepButtonBind() }) { Text("Cancel") }
            }
            input in 5..8 -> {
                Text("Input $input fires steps", color = ByhColors.Text)
                Row {
                    TextButton(onClick = { vm.session.beginStepButtonBind() }, enabled = !armed) { Text("Rebind") }
                    TextButton(onClick = { vm.session.clearStepButton() }) { Text("Clear") }
                }
            }
            else -> OutlinedButton(onClick = { vm.session.beginStepButtonBind() }, enabled = !armed) {
                Text("Bind hardware button")
            }
        }
        if (armed && !listening) Detail("Turn the arm switch off to bind a button")
    }
}

@Composable
private fun HealthSummary(show: Show, state: ShowState, checks: Collection<ReceiverCheck>) {
    val total = show.receivers.size
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("Receiver checks", color = ByhColors.Text, fontWeight = FontWeight.SemiBold)
        if (checks.isEmpty()) {
            Detail("Checking…")
            return@Column
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Metric("Online", checks.count { it.online }, total, Modifier.weight(1f))
            Metric("Continuity", checks.sumOf { it.connectedOutputs }, checks.sumOf { it.outputs }, Modifier.weight(1f))
        }
        if (!show.isSequence) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Metric("Loaded", checks.count { it.loaded }, total, Modifier.weight(1f))
                when (state.phase) {
                    ShowPhase.RUNNING -> Metric("Playing", checks.count { it.playback == Playback.PLAYING }, total, Modifier.weight(1f))
                    ShowPhase.PAUSED -> Metric("Paused", checks.count { it.playback == Playback.PAUSED }, total, Modifier.weight(1f))
                    else -> Metric("Start ready", if (state.isLive) checks.count { it.ready } else null, total, Modifier.weight(1f))
                }
            }
            if ((state.phase == ShowPhase.RUNNING || state.phase == ShowPhase.PAUSED) && checks.any { it.playback == null })
                Detail("Some receivers have no playback report.")
        }
    }
}

@Composable
private fun Metric(label: String, count: Int?, total: Int, modifier: Modifier) {
    val warning = count != null && count < total
    Column(modifier.background(ByhColors.Surface, RoundedCornerShape(10.dp)).padding(12.dp)) {
        Detail(label)
        Text(
            if (count == null) "—" else "$count / $total",
            color = if (warning) ByhColors.Warn else ByhColors.Text, fontWeight = FontWeight.SemiBold, fontSize = 19.sp,
        )
    }
}

@Composable
private fun ReceiverRow(
    label: String,
    count: Int,
    check: ReceiverCheck?,
    sequence: Boolean,
    phase: ShowPhase,
    canSwap: Boolean,
    transmitOnly: Boolean = false,
    onSwap: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().background(ByhColors.Surface, RoundedCornerShape(10.dp)).padding(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(label, color = ByhColors.Text, fontWeight = FontWeight.SemiBold)
            val status = when {
                transmitOnly -> "433 MHz · Transmit only"
                check == null -> "Checking"
                !check.online -> "Offline"
                sequence -> "Online"
                phase == ShowPhase.RUNNING || phase == ShowPhase.PAUSED -> when (check.playback) {
                    Playback.PLAYING -> "Playing"
                    Playback.PAUSED -> "Paused"
                    Playback.IDLE -> "Idle"
                    null -> "No playback report"
                }
                !check.loaded -> "Load unconfirmed"
                check.ready && (phase == ShowPhase.STARTING || phase == ShowPhase.COUNTDOWN) -> "Start ready"
                else -> "Loaded"
            }
            val warning = check != null && (!check.online || (!sequence && !check.loaded))
            val battery = check?.battery?.let { " · $it%" }.orEmpty()
            Detail("$count ${if (count == 1) "cue" else "cues"} · $status$battery", if (warning) ByhColors.Warn else ByhColors.TextDim)
            if (check?.online == true) {
                if ((check.battery ?: 100) < 20) Detail("Low battery", ByhColors.Warn)
                if (check.unavailable.isNotEmpty()) Detail("Unavailable · ${check.unavailable.joinToString()}", ByhColors.Danger)
                if (check.open.isNotEmpty()) Detail("Open · ${check.open.joinToString()}", ByhColors.Warn)
                if (check.unknown.isNotEmpty()) Detail("No reading · ${check.unknown.joinToString()}")
            }
        }
        if (canSwap) TextButton(onClick = onSwap) { Text("Swap") }
    }
}

@Composable
private fun StartDialog(vm: AppViewModel, show: Show, blocked: String?, onDismiss: () -> Unit) {
    val now by vm.now.collectAsStateWithLifecycle()
    val issues = remember(now) { vm.session.precheck() }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Start show?") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(show.name, fontWeight = FontWeight.SemiBold)
                Text("The countdown lasts 25 seconds. Keep the physical arm switch on. Turning it off stops the show.")
                if (show.bilusocnCues.isNotEmpty()) Text("433 MHz cues use this phone. Keep the app open.")
                if (blocked != null) Text(blocked, color = ByhColors.Warn)
                if (issues.isNotEmpty()) {
                    Text("Pre-start check", color = ByhColors.Warn, fontWeight = FontWeight.SemiBold)
                    issues.forEach { Text("• $it", color = ByhColors.Warn, fontSize = 14.sp) }
                }
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    onDismiss()
                    vm.session.startShow()
                },
                enabled = blocked == null, colors = dangerColors(),
            ) { Text(if (issues.isEmpty()) "Start" else "Start anyway") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

@Composable
private fun SwapDialog(show: Show, from: String, onDismiss: () -> Unit, onSwap: (String) -> Unit) {
    var to by remember(from) { mutableStateOf("") }
    val label = show.labelFor(from)
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Replace $label") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(
                    when {
                        show.isSequence -> "All cues for $label move to the new receiver. Sequence steps stay on this phone."
                        from.toIntOrNull() == null -> "The show reloads and $label is reset. All its cues move to the new receiver."
                        else -> "The show reloads. All cues for $label move to the new receiver."
                    },
                )
                OutlinedTextField(
                    value = to, onValueChange = { to = it },
                    label = { Text("New receiver") }, placeholder = { Text("RX12 or a zone number") },
                    singleLine = true, modifier = Modifier.fillMaxWidth(),
                )
            }
        },
        confirmButton = { Button(onClick = { onSwap(to) }, enabled = to.isNotBlank()) { Text("Swap") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

@Composable
private fun Detail(text: String, color: Color = ByhColors.TextDim) {
    Text(text, color = color, fontSize = 14.sp, lineHeight = 19.sp)
}

@Composable
private fun dangerColors() = ButtonDefaults.buttonColors(containerColor = ByhColors.Danger, contentColor = Color.Black)

private fun Show.labelFor(id: String): String {
    val label = if (id.toIntOrNull() == null) id else "Zone $id"
    return receiverLabels[id]?.takeIf { it.isNotBlank() && it != id }?.let { "$it · $label" } ?: label
}

private fun ShowCue.destination() = if (native) zone else "Zone $zone"

private fun cueLabel(cue: ShowCue): String {
    val name = if (cue.name.isBlank()) "" else " · ${cue.name}"
    return "${cue.destination()} · Cue ${cue.target}$name"
}
