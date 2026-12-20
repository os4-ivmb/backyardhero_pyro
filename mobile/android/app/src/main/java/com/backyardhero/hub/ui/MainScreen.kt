package com.backyardhero.hub.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Bolt
import androidx.compose.material.icons.filled.Movie
import androidx.compose.material.icons.filled.Router
import androidx.compose.material.icons.filled.Sensors
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Usb
import androidx.compose.material.icons.filled.Wifi
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.backyardhero.hub.AppViewModel
import com.backyardhero.hub.R
import com.backyardhero.hub.net.LinkMode
import com.backyardhero.hub.net.LinkState
import com.backyardhero.hub.session.ShowPhase
import com.backyardhero.hub.ui.connect.ConnectScreen
import com.backyardhero.hub.ui.manual.ManualFireTab
import com.backyardhero.hub.ui.receivers.ReceiversTab
import com.backyardhero.hub.ui.settings.HubSettingsSheet
import com.backyardhero.hub.ui.show.CueSheet
import com.backyardhero.hub.ui.show.ShowLibrary
import com.backyardhero.hub.ui.show.ShowTab
import com.backyardhero.hub.ui.theme.ByhColors

private enum class Tab(val label: String, val icon: ImageVector) {
    CONNECT("Connect", Icons.Filled.Router), SHOW("Shows", Icons.Filled.Movie),
    RECEIVERS("Receivers", Icons.Filled.Sensors), MANUAL("Manual fire", Icons.Filled.Bolt)
}

private val offlineTabs = listOf(Tab.CONNECT, Tab.SHOW)
private val hubTabs = listOf(Tab.SHOW, Tab.RECEIVERS, Tab.MANUAL)

@Composable
fun MainScreen(vm: AppViewModel) {
    val link by vm.client.state.collectAsStateWithLifecycle()
    val hasConnected by vm.hasConnected.collectAsStateWithLifecycle()
    val state by vm.session.show.collectAsStateWithLifecycle()
    val connected = link is LinkState.Connected
    val inSession = connected || (hasConnected && link !is LinkState.NoHub)
    val tabs = if (inSession) hubTabs else offlineTabs
    var selected by rememberSaveable { mutableStateOf(Tab.CONNECT) }
    var settingsOpen by remember { mutableStateOf(false) }
    var previewLoadout by rememberSaveable { mutableStateOf(false) }
    var previewKey by rememberSaveable { mutableStateOf<String?>(null) }
    val holder = rememberSaveableStateHolder()
    val snackbar = remember { SnackbarHostState() }
    val live = state.isLive || state.sequenceFiring
    val tab = if (selected in tabs) selected else tabs.first()

    LaunchedEffect(inSession) {
        if (!inSession) settingsOpen = false
        if (selected !in tabs) selected = tabs.first()
    }
    // A physical switch can change the session while an operator is reviewing a plan.
    LaunchedEffect(live) {
        if (live) {
            previewKey = null
            settingsOpen = false
            selected = Tab.SHOW
        }
    }
    LaunchedEffect(vm) { vm.session.events.collect { snackbar.showSnackbar(it) } }
    BackHandler(enabled = tab != tabs.first() && previewKey == null) { selected = tabs.first() }

    Scaffold(
        containerColor = ByhColors.Background,
        topBar = {
            if (inSession) StatusBar(vm, onSettings = { settingsOpen = true })
            else OfflineHeader()
        },
        snackbarHost = { SnackbarHost(snackbar) },
        bottomBar = {
            NavigationBar(containerColor = ByhColors.Surface) {
                for (t in tabs) {
                    NavigationBarItem(
                        selected = tab == t,
                        onClick = { previewKey = null; selected = t },
                        icon = { Icon(t.icon, contentDescription = null) },
                        label = { Text(if (t == Tab.SHOW && state.show != null) "Console" else t.label) },
                        colors = NavigationBarItemDefaults.colors(
                            indicatorColor = ByhColors.Accent.copy(alpha = 0.16f),
                            selectedIconColor = ByhColors.Accent, selectedTextColor = ByhColors.Accent,
                        ),
                    )
                }
            }
        },
    ) { padding ->
        Box(
            Modifier.fillMaxSize().padding(padding).consumeWindowInsets(padding).imePadding(),
            contentAlignment = Alignment.TopCenter,
        ) {
            Box(Modifier.widthIn(max = 760.dp).fillMaxSize()) {
                when (tab) {
                    Tab.CONNECT -> ConnectScreen(vm)
                    Tab.SHOW -> {
                        val shows by vm.shows.collectAsStateWithLifecycle()
                        val preview = previewKey?.let { key ->
                            state.show?.takeIf { it.storeKey == key } ?: shows.firstOrNull { it.storeKey == key }
                        }
                        when {
                            preview != null && !live -> CueSheet(preview, previewLoadout, vm) { previewKey = null }
                            state.show != null -> ShowTab(vm) { previewLoadout = false; previewKey = it.storeKey }
                            else -> holder.SaveableStateProvider("library") {
                                ShowLibrary(vm, connected) { show, loadout ->
                                    previewLoadout = loadout
                                    previewKey = show.storeKey
                                }
                            }
                        }
                    }
                    Tab.RECEIVERS -> holder.SaveableStateProvider("receivers") { ReceiversTab(vm) }
                    Tab.MANUAL -> ManualFireTab(vm)
                }
            }
        }
    }
    if (settingsOpen && inSession) HubSettingsSheet(vm, onDismiss = { settingsOpen = false })
}

@Composable
private fun OfflineHeader() {
    Row(
        Modifier.fillMaxWidth().background(ByhColors.Surface).statusBarsPadding().padding(end = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Image(painterResource(R.drawable.ic_launcher_foreground), null, Modifier.size(54.dp))
        Text("Backyard Hero", Modifier.weight(1f), fontWeight = FontWeight.Bold, fontSize = 18.sp)
        Text("No hub linked", color = ByhColors.TextDim, fontSize = 13.sp)
    }
}

@Composable
private fun StatusBar(vm: AppViewModel, onSettings: () -> Unit) {
    val link by vm.client.state.collectAsStateWithLifecycle()
    val mode by vm.client.mode.collectAsStateWithLifecycle()
    val dongle by vm.session.dongle.collectAsStateWithLifecycle()
    val switches by vm.session.switches.collectAsStateWithLifecycle()
    val show by vm.session.show.collectAsStateWithLifecycle()
    val now by vm.now.collectAsStateWithLifecycle()
    val connected = link is LinkState.Connected
    val silent = connected && dongle.silent(now)
    val congested = dongle.queueMax > 0 && dongle.queue * 4 > dongle.queueMax * 3
    Column(
        Modifier.fillMaxWidth().background(ByhColors.Surface).statusBarsPadding()
            .padding(start = 16.dp, end = 6.dp, bottom = 8.dp)
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Icon(
                if (mode == LinkMode.USB) Icons.Filled.Usb else Icons.Filled.Wifi, null, Modifier.size(20.dp),
                tint = if (connected && !silent) ByhColors.Ok else ByhColors.Danger,
            )
            Text(
                when {
                    !connected -> "Reconnecting…"
                    silent -> "Dongle silent"
                    mode == LinkMode.USB -> "USB connected"
                    else -> link.label
                },
                Modifier.weight(1f), fontWeight = FontWeight.SemiBold, fontSize = 15.sp,
                maxLines = 1, overflow = TextOverflow.Ellipsis,
                color = if (connected && !silent) ByhColors.Text else ByhColors.Danger,
            )
            val known = connected && switches.known
            val armed = known && switches.armed
            Text(
                when {
                    !known -> "ARM ?"
                    armed -> "ARMED"
                    silent -> "ARM ?"
                    else -> "DISARMED"
                },
                color = if (armed) Color.Black else ByhColors.Text, fontSize = 12.sp, fontWeight = FontWeight.Bold,
                modifier = Modifier.background(if (armed) ByhColors.Danger else ByhColors.SurfaceHigh, RoundedCornerShape(6.dp))
                    .padding(horizontal = 8.dp, vertical = 3.dp),
            )
            IconButton(onClick = onSettings) { Icon(Icons.Filled.Settings, "Hub settings", tint = ByhColors.TextDim) }
        }
        Row(
            Modifier.fillMaxWidth().padding(end = 10.dp), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            ReceiverCount(vm, now, connected && !silent)
            if (connected && !silent) {
                Text(
                    "Q ${dongle.queue}/${dongle.queueMax} · Ch ${dongle.rfChannel ?: "?"}",
                    color = if (congested) ByhColors.Warn else ByhColors.TextDim, fontSize = 12.sp,
                )
            }
            val status = when (show.phase) {
                ShowPhase.IDLE -> if (switches.manualEngaged) "Manual" else "Idle"
                ShowPhase.LOADING -> "Loading"
                ShowPhase.LOADED -> if (show.sequenceFiring) "Step active" else "Loaded"
                ShowPhase.LOAD_ERROR -> "Load error"
                ShowPhase.STARTING, ShowPhase.COUNTDOWN -> "T−${((show.startAtMs ?: now) - now).coerceAtLeast(0).plus(999) / 1000}s"
                ShowPhase.RUNNING -> clock(now - (show.startAtMs ?: now))
                ShowPhase.PAUSED -> "Paused"
                ShowPhase.COMPLETE -> "Complete"
            }
            Text(status, color = if (show.phase == ShowPhase.LOAD_ERROR) ByhColors.Danger else ByhColors.Accent,
                fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
        }
    }
}

@Composable
private fun RowScope.ReceiverCount(vm: AppViewModel, now: Long, fresh: Boolean) {
    val receivers by vm.displayedReceivers.collectAsStateWithLifecycle()
    val registered by vm.session.registered.collectAsStateWithLifecycle()
    val known = receivers.size + registered.count { it !in receivers }
    val online = receivers.values.count { it.online(now) }
    Text(
        if (fresh) "$online/$known online" else "Status unavailable",
        Modifier.weight(1f), fontSize = 12.sp,
        color = if (fresh && online != known) ByhColors.Warn else ByhColors.TextDim,
    )
}

fun clock(ms: Long): String {
    val seconds = ms.coerceAtLeast(0) / 1000
    return "${seconds / 60}:${(seconds % 60).toString().padStart(2, '0')}"
}
