package com.backyardhero.hub.ui.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.PrimaryTabRow
import androidx.compose.material3.Slider
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.backyardhero.hub.AppViewModel
import com.backyardhero.hub.net.LinkMode
import com.backyardhero.hub.net.LinkState
import com.backyardhero.hub.ui.connect.LinkModeSelect
import com.backyardhero.hub.ui.theme.ByhColors
import kotlin.math.roundToInt

private enum class SettingsPage(val title: String) {
    DEVICE("Device"), WIFI("Wi-Fi"), LOG("Console")
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HubSettingsSheet(vm: AppViewModel, onDismiss: () -> Unit) {
    var page by rememberSaveable { mutableStateOf(SettingsPage.DEVICE) }
    val link by vm.client.state.collectAsStateWithLifecycle()

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = ByhColors.Surface,
        dragHandle = null,
    ) {
        Column(Modifier.fillMaxWidth().fillMaxHeight(0.92f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                PrimaryTabRow(
                    selectedTabIndex = page.ordinal,
                    modifier = Modifier.weight(1f),
                    containerColor = ByhColors.Surface,
                    divider = {},
                ) {
                    SettingsPage.entries.forEach { item ->
                        Tab(
                            selected = page == item,
                            onClick = { page = item },
                            selectedContentColor = ByhColors.Accent,
                            unselectedContentColor = ByhColors.TextDim,
                        ) {
                            Text(item.title, modifier = Modifier.padding(vertical = 14.dp), fontSize = 14.sp)
                        }
                    }
                }
                IconButton(onClick = onDismiss) {
                    Icon(Icons.Filled.Close, contentDescription = "Close settings")
                }
            }
            HorizontalDivider(color = ByhColors.Outline)
            when (page) {
                SettingsPage.DEVICE -> DeviceSettings(vm, link, onDismiss)
                SettingsPage.WIFI -> WifiSettings(vm, link is LinkState.Connected)
                SettingsPage.LOG -> HubConsole(vm.session.log)
            }
        }
    }
}

@Composable
private fun DeviceSettings(vm: AppViewModel, link: LinkState, onDismiss: () -> Unit) {
    val mode by vm.client.mode.collectAsStateWithLifecycle()
    Column(
        Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Heading("Connection")
        LinkModeSelect(mode, vm::setLinkMode)
        LinkHealth(vm, link)
        OutlinedButton(
            onClick = { vm.forgetHub(); onDismiss() },
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text(if (mode == LinkMode.USB) "Disconnect" else "Disconnect / find another hub")
        }
        HorizontalDivider(color = ByhColors.Outline)
        LedBrightness(vm)
    }
}

@Composable
private fun LinkHealth(vm: AppViewModel, link: LinkState) {
    val now by vm.now.collectAsStateWithLifecycle()
    val dongle by vm.session.dongle.collectAsStateWithLifecycle()
    val switches by vm.session.switches.collectAsStateWithLifecycle()
    val stepInput by vm.session.stepInput.collectAsStateWithLifecycle()
    val connected = link as? LinkState.Connected
    val fresh = connected != null && !dongle.silent(now)
    val info = connected?.info
    val ageSec = dongle.lastTickPhoneMs?.let { (now - it).coerceAtLeast(0) / 1000 }
    val (status, color) = when (link) {
        LinkState.NoHub -> "Disconnected" to ByhColors.Danger
        is LinkState.Connecting -> "Connecting…" to ByhColors.Warn
        is LinkState.Reconnecting -> "Reconnecting…" to ByhColors.Warn
        is LinkState.Connected -> (if (info == null) "USB serial" else link.label) to ByhColors.Ok
    }
    Column(
        Modifier.fillMaxWidth().background(ByhColors.SurfaceHigh, RoundedCornerShape(12.dp)).padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        InfoLine(if (connected != null) "Connected to" else "Link", status, color)
        if (link is LinkState.Reconnecting) Text(link.reason, color = ByhColors.Warn, fontSize = 13.sp)
        if (connected != null) {
            val tick = when {
                ageSec == null -> "Waiting for status"
                !fresh -> "Silent · ${ageSec}s ago"
                ageSec == 0L -> "Just now"
                else -> "${ageSec}s ago"
            }
            InfoLine("Last report", tick, if (fresh) ByhColors.Text else ByhColors.Warn)
            val firmware = dongle.fw?.takeIf { ageSec != null && it > 0 } ?: info?.fw?.takeIf { it > 0 }
            InfoLine("Firmware", firmware?.let { "v$it" } ?: "—")
            info?.apChannel?.takeIf { it > 0 }?.let { InfoLine("Wi-Fi channel", it.toString()) }
        }
        if (fresh) {
            InfoLine("Radio channel", dongle.rfChannel?.toString() ?: "—")
            InfoLine("Average latency", "${dongle.avgLatencyMs} ms")
            if (dongle.queueMax > 0) {
                val fraction = (dongle.queue.toFloat() / dongle.queueMax).coerceIn(0f, 1f)
                val queueColor = when {
                    fraction == 1f -> ByhColors.Danger
                    fraction > .75f -> ByhColors.Warn
                    else -> ByhColors.Ok
                }
                InfoLine("Command queue", "${dongle.queue} / ${dongle.queueMax}", queueColor)
                LinearProgressIndicator(
                    progress = { fraction },
                    modifier = Modifier.fillMaxWidth(),
                    color = queueColor,
                    trackColor = ByhColors.Outline,
                )
            }
        }
    }

    Heading(if (switches.virtual != null) "Virtual switches" else "Hardware switches")
    if (fresh && switches.known) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            SwitchReading("Arm", switches.armed, Modifier.weight(1f))
            SwitchReading("Start", switches.startEngaged, Modifier.weight(1f))
            SwitchReading("Manual", switches.manualEngaged, Modifier.weight(1f))
        }
    } else {
        Text("Waiting for current switch readings", color = ByhColors.TextDim, fontSize = 14.sp)
    }
    if (stepInput in 5..8) InfoLine("Step button", "Input $stepInput")
}

@Composable
private fun SwitchReading(name: String, on: Boolean, modifier: Modifier) {
    Column(
        modifier
            .background(ByhColors.SurfaceHigh, RoundedCornerShape(10.dp))
            .semantics(mergeDescendants = true) {}
            .padding(10.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(name, color = ByhColors.TextDim, fontSize = 13.sp)
        Text(
            if (on) "On" else "Off",
            color = if (on) ByhColors.Warn else ByhColors.Text,
            fontWeight = FontWeight.SemiBold,
        )
    }
}

@Composable
private fun LedBrightness(vm: AppViewModel) {
    val brightness by vm.session.ledBrightness.collectAsStateWithLifecycle()
    var value by remember(brightness) { mutableFloatStateOf(brightness.toFloat()) }
    Column {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Heading("Dongle LEDs")
            Text("${value.roundToInt()}%", color = ByhColors.Accent)
        }
        Slider(
            value = value,
            onValueChange = { value = it },
            onValueChangeFinished = { vm.session.setLedBrightness(value.roundToInt()) },
            valueRange = 1f..100f,
            steps = 98,
            modifier = Modifier.fillMaxWidth().semantics { contentDescription = "Dongle LED brightness" },
        )
        Text("This phone remembers the brightness for future connections.", color = ByhColors.TextDim, fontSize = 13.sp)
    }
}

@Composable
private fun WifiSettings(vm: AppViewModel, connected: Boolean) {
    val wifi by vm.session.wifi.collectAsStateWithLifecycle()
    var confirmReset by remember(connected, wifi?.ssid) { mutableStateOf(false) }
    var ssid by remember(wifi?.ssid) { mutableStateOf(wifi?.ssid.orEmpty()) }
    var pass by remember(connected, wifi?.ssid) { mutableStateOf("") }

    LaunchedEffect(connected) {
        if (connected) vm.session.requestWifiConfig()
    }
    Column(
        Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Heading("Hub Wi-Fi")
        if (!connected) {
            Text("Connect to a hub to view network settings.", color = ByhColors.TextDim)
            return@Column
        }
        val config = wifi
        if (config == null) {
            Text("Waiting for network settings. Only hub-capable dongles report them.", color = ByhColors.TextDim)
            OutlinedButton(onClick = vm.session::requestWifiConfig) { Text("Try again") }
            return@Column
        }
        InfoLine("Active network", if (config.hubActive) config.activeSsid ?: "—" else "Off")
        if (config.hubActive) config.apChannel?.let { InfoLine("Wi-Fi channel", it.toString()) }
        InfoLine("Stored name", config.ssid + if (config.ssidDefault) " (default)" else "")
        val passwordStatus = when {
            config.passDefault -> "Default · change it"
            config.passSet -> "Custom"
            else -> "Unknown"
        }
        InfoLine("Password", passwordStatus, if (config.passDefault) ByhColors.Warn else ByhColors.Text)
        if (config.rebootRequired) {
            Text("Saved. Power-cycle the hub to apply changes.", color = ByhColors.Warn)
        }
        if (!config.ok) Text(config.err ?: "Wi-Fi settings rejected", color = ByhColors.Danger)
        HorizontalDivider(color = ByhColors.Outline)
        Heading("Edit network")
        Text("Changes apply the next time the hub powers up.", color = ByhColors.TextDim, fontSize = 14.sp)
        val validName = isValidNetworkName(ssid)
        val validPass = pass.isEmpty() || isValidHubPassword(pass)
        OutlinedTextField(
            value = ssid,
            onValueChange = { ssid = it },
            label = { Text("Network name") },
            singleLine = true,
            isError = !validName,
            supportingText = { if (!validName) Text("Use 1–32 bytes without control characters.") },
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = pass,
            onValueChange = { pass = it },
            label = { Text("New password") },
            singleLine = true,
            isError = !validPass,
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
            supportingText = {
                Text(if (pass.isEmpty()) "Leave blank to keep the current password." else "8–63 printable ASCII characters")
            },
            modifier = Modifier.fillMaxWidth(),
        )
        val nameChanged = ssid != config.ssid
        Button(
            onClick = {
                vm.session.setWifi(ssid.takeIf { nameChanged }, pass.ifEmpty { null })
                pass = ""
            },
            enabled = validName && validPass && (nameChanged || pass.isNotEmpty()),
            modifier = Modifier.fillMaxWidth(),
        ) { Text("Save network") }
        TextButton(onClick = { confirmReset = true }, modifier = Modifier.fillMaxWidth()) {
            Text("Reset to defaults", color = ByhColors.Danger)
        }
    }

    if (confirmReset && connected) {
        AlertDialog(
            onDismissRequest = { confirmReset = false },
            title = { Text("Reset hub Wi-Fi?") },
            text = { Text("The hub will use its default network name and password on its next power-up.") },
            confirmButton = {
                TextButton(onClick = {
                    vm.session.resetWifi()
                    ssid = wifi?.ssid.orEmpty()
                    pass = ""
                    confirmReset = false
                }) { Text("Reset", color = ByhColors.Danger) }
            },
            dismissButton = { TextButton(onClick = { confirmReset = false }) { Text("Cancel") } },
        )
    }
}

// Match the Omni's UTF-8 byte limit and printable ASCII password checks.
internal fun isValidNetworkName(value: String) =
    value.length in 1..32 && value.isNotBlank() && value.encodeToByteArray().size <= 32 &&
        value.none { it.code < 32 || it.code == 127 }

internal fun isValidHubPassword(value: String) =
    value.length in 8..63 && value.all { it.code in 32..126 }

@Composable
private fun Heading(title: String) {
    Text(
        title, color = ByhColors.Text, fontSize = 17.sp, fontWeight = FontWeight.SemiBold,
        modifier = Modifier.semantics { heading() },
    )
}

@Composable
private fun InfoLine(label: String, value: String, color: Color = ByhColors.Text) {
    Row(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}) {
        Text(label, color = ByhColors.TextDim, fontSize = 14.sp, modifier = Modifier.weight(1f))
        Text(value, color = color, fontSize = 14.sp, textAlign = TextAlign.End, modifier = Modifier.weight(1f))
    }
}
