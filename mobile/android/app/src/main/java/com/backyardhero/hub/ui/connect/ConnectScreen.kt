package com.backyardhero.hub.ui.connect

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.location.LocationManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Router
import androidx.compose.material.icons.filled.Usb
import androidx.compose.material.icons.filled.Wifi
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.backyardhero.hub.AppViewModel
import com.backyardhero.hub.net.HubDefaults
import com.backyardhero.hub.net.JoinState
import com.backyardhero.hub.net.LinkMode
import com.backyardhero.hub.net.LinkState
import com.backyardhero.hub.net.UsbStatus
import com.backyardhero.hub.net.WifiNetworkInfo
import com.backyardhero.hub.ui.theme.ByhColors

fun wifiScanPermissions(): Array<String> = buildList {
    add(Manifest.permission.ACCESS_COARSE_LOCATION)
    add(Manifest.permission.ACCESS_FINE_LOCATION)
    if (Build.VERSION.SDK_INT >= 33) add(Manifest.permission.NEARBY_WIFI_DEVICES)
}.toTypedArray()

private fun hasScanPermission(ctx: Context) = wifiScanPermissions().all {
    ContextCompat.checkSelfPermission(ctx, it) == PackageManager.PERMISSION_GRANTED
}

private fun locationOn(ctx: Context): Boolean {
    val lm = ctx.getSystemService(Context.LOCATION_SERVICE) as LocationManager
    return lm.isLocationEnabled
}

@Composable
fun ConnectScreen(vm: AppViewModel) {
    val ctx = LocalContext.current
    val link by vm.client.state.collectAsStateWithLifecycle()
    val mode by vm.client.mode.collectAsStateWithLifecycle()
    val networks by vm.wifi.scanResults.collectAsStateWithLifecycle()
    val scanning by vm.wifi.scanning.collectAsStateWithLifecycle()
    val joinState by vm.wifi.joinState.collectAsStateWithLifecycle()

    var permissionGranted by remember { mutableStateOf(hasScanPermission(ctx)) }
    var permissionRequested by rememberSaveable { mutableStateOf(false) }
    var locationEnabled by remember { mutableStateOf(locationOn(ctx)) }
    var wifiEnabled by remember { mutableStateOf(vm.wifi.wifiEnabled) }
    var joinTarget by remember { mutableStateOf<WifiNetworkInfo?>(null) }
    var showAll by rememberSaveable { mutableStateOf(false) }
    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { permissionGranted = hasScanPermission(ctx) }

    LifecycleResumeEffect(ctx) {
        permissionGranted = hasScanPermission(ctx)
        locationEnabled = locationOn(ctx)
        wifiEnabled = vm.wifi.wifiEnabled
        onPauseOrDispose { }
    }
    val canScan = mode == LinkMode.WIRELESS && permissionGranted && locationEnabled && wifiEnabled
    LaunchedEffect(canScan) { if (canScan) vm.wifi.scan() }
    val visible = remember(networks, showAll) { if (showAll) networks else networks.filter { it.looksLikeHub } }

    // Keep the entire connection flow reachable on small screens, in landscape
    // and with large text. Permission prompts only follow an explicit scan request.
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            Text("Connect a hub", fontSize = 24.sp, fontWeight = FontWeight.Bold)
            Spacer(Modifier.height(12.dp))
            LinkModeSelect(mode, vm::setLinkMode)
        }
        if (mode == LinkMode.USB) {
            item { Column { UsbConnectBody(vm) } }
            return@LazyColumn
        }
        item { HubSearchCard(link, joinState, onRetryJoin = { vm.wifi.clearJoinError() }) }
        item {
            OutlinedButton(
                onClick = { ctx.startActivity(Intent(Settings.ACTION_WIFI_SETTINGS)) },
                modifier = Modifier.fillMaxWidth(),
            ) { Text("Open Wi-Fi settings") }
        }
        when {
            !wifiEnabled -> item {
                NoticeCard("Wi-Fi is off", "Turn on Wi-Fi to find the hub.", "Turn on Wi-Fi") {
                    ctx.startActivity(Intent(Settings.Panel.ACTION_WIFI))
                }
            }
            !permissionGranted -> item {
                NoticeCard(
                    "Scan for nearby hubs",
                    "Android requires precise location access to list Wi-Fi networks. " +
                        "You can also join the hub in Wi-Fi settings without scanning here.",
                    if (permissionRequested) "App permissions" else "Allow scanning",
                ) {
                    if (permissionRequested) {
                        ctx.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${ctx.packageName}")))
                    } else {
                        permissionRequested = true
                        permissionLauncher.launch(wifiScanPermissions())
                    }
                }
            }
            !locationEnabled -> item {
                NoticeCard("Location is off", "Turn on location to scan for networks.", "Location settings") {
                    ctx.startActivity(Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS))
                }
            }
            else -> {
                item {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            if (showAll) "Nearby networks" else "Nearby hubs",
                            fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f),
                        )
                        TextButton(onClick = { showAll = !showAll }) { Text(if (showAll) "Hubs only" else "Show all") }
                        if (scanning) {
                            CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                        } else {
                            IconButton(onClick = { vm.wifi.scan() }) { Icon(Icons.Filled.Refresh, "Scan again") }
                        }
                    }
                }
                if (visible.isEmpty()) item {
                    Text(
                        if (showAll) "No networks found yet." else
                            "No ${HubDefaults.SSID_PREFIX} networks found. Choose Show all if you renamed the hub.",
                        color = ByhColors.TextDim, fontSize = 14.sp,
                    )
                }
                items(visible, key = { it.ssid }) { net -> NetworkRow(net) { joinTarget = net } }
            }
        }
    }

    joinTarget?.let { net ->
        JoinDialog(
            net = net,
            onDismiss = { joinTarget = null },
            onJoin = { pass ->
                vm.wifi.join(net.ssid, pass.ifEmpty { null })
                joinTarget = null
            },
            onOpenSettings = {
                joinTarget = null
                ctx.startActivity(Intent(Settings.Panel.ACTION_WIFI))
            },
        )
    }
}

@Composable
private fun UsbConnectBody(vm: AppViewModel) {
    val status by vm.client.usbStatus.collectAsStateWithLifecycle()
    val (title, detail, busy) = when (val s = status) {
        UsbStatus.Idle, UsbStatus.NoDevice -> Triple(
            "Waiting for a dongle",
            "Connect the powered dongle to this phone with a USB data cable.",
            false,
        )
        is UsbStatus.NeedsPermission -> Triple(
            "Allow USB access",
            "Android asks once before the app can open the dongle's serial port.",
            false,
        )
        is UsbStatus.Opening -> Triple("Opening USB serial", s.name, true)
        is UsbStatus.Open -> Triple("USB connected", s.name, true)
        is UsbStatus.Error -> Triple(
            if (s.retrying) "Reconnecting" else "Couldn't open USB",
            s.message,
            s.retrying,
        )
        UsbStatus.Held -> Triple(
            "Disconnected",
            "The dongle can stay plugged in. Connect when you want the serial port again.",
            false,
        )
        UsbStatus.Unsupported -> Triple(
            "USB host isn't available",
            "This phone can't run a dongle from its USB-C port. Use Wireless instead.",
            false,
        )
    }
    Row(
        Modifier
            .fillMaxWidth()
            .background(ByhColors.Surface, RoundedCornerShape(12.dp))
            .border(1.dp, ByhColors.Outline, RoundedCornerShape(12.dp))
            .padding(16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (busy) CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 3.dp)
        else Icon(Icons.Filled.Usb, null, tint = ByhColors.Accent, modifier = Modifier.size(28.dp))
        Spacer(Modifier.width(16.dp))
        Column(Modifier.weight(1f)) {
            Text(title, color = ByhColors.Text, fontWeight = FontWeight.SemiBold)
            Text(detail, color = ByhColors.TextDim, fontSize = 13.sp)
        }
    }
    Spacer(Modifier.height(12.dp))
    when (val s = status) {
        is UsbStatus.NeedsPermission -> Button(
            onClick = { vm.client.requestUsbPermission() },
            modifier = Modifier.fillMaxWidth(),
        ) { Text("Allow USB access") }
        is UsbStatus.Error -> if (!s.retrying) Button(
            onClick = { vm.client.resumeUsb() },
            modifier = Modifier.fillMaxWidth(),
        ) { Text("Try again") }
        UsbStatus.Held -> Button(
            onClick = { vm.client.resumeUsb() },
            modifier = Modifier.fillMaxWidth(),
        ) { Text("Connect") }
        UsbStatus.NoDevice, UsbStatus.Idle -> OutlinedButton(
            onClick = { vm.client.resumeUsb() },
            modifier = Modifier.fillMaxWidth(),
        ) { Text("Check again") }
        else -> Unit
    }
}

@Composable
private fun HubSearchCard(link: LinkState, join: JoinState, onRetryJoin: () -> Unit) {
    val (title, detail, busy) = when {
        link is LinkState.Connecting -> Triple("Hub found", "Connecting to ${link.label}…", true)
        link is LinkState.Reconnecting -> Triple("Hub found", "Retrying: ${link.reason}", true)
        join is JoinState.Joining -> Triple("Joining ${join.ssid}", "Confirm in the system dialog if asked.", true)
        join is JoinState.Joined -> Triple("Joined ${join.ssid}", "Looking for the hub server…", true)
        join is JoinState.Failed -> Triple("Couldn't join", join.reason, false)
        else -> Triple("Waiting for a hub", "Join the hub’s Wi-Fi network to connect automatically.", false)
    }
    Row(
        Modifier
            .fillMaxWidth()
            .background(ByhColors.Surface, RoundedCornerShape(12.dp))
            .border(1.dp, ByhColors.Outline, RoundedCornerShape(12.dp))
            .padding(16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (busy) CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 3.dp)
        else Icon(Icons.Filled.Router, null, tint = if (join is JoinState.Failed) ByhColors.Danger else ByhColors.Accent, modifier = Modifier.size(28.dp))
        Spacer(Modifier.width(16.dp))
        Column(Modifier.weight(1f)) {
            Text(title, color = ByhColors.Text, fontWeight = FontWeight.SemiBold)
            Text(detail, color = ByhColors.TextDim, fontSize = 13.sp)
        }
        if (join is JoinState.Failed) TextButton(onClick = onRetryJoin) { Text("OK") }
    }
}

@Composable
private fun NoticeCard(title: String, body: String, action: String, onAction: () -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .padding(bottom = 16.dp)
            .background(ByhColors.SurfaceHigh, RoundedCornerShape(12.dp))
            .padding(16.dp)
    ) {
        Text(title, color = ByhColors.Warn, fontWeight = FontWeight.SemiBold)
        Text(body, color = ByhColors.TextDim, fontSize = 13.sp)
        Spacer(Modifier.height(8.dp))
        Button(onClick = onAction) { Text(action) }
    }
}

@Composable
private fun NetworkRow(net: WifiNetworkInfo, onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .background(if (net.looksLikeHub) ByhColors.SurfaceHigh else ByhColors.Surface, RoundedCornerShape(10.dp))
            .border(1.dp, if (net.looksLikeHub) ByhColors.Accent else ByhColors.Outline, RoundedCornerShape(10.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(Icons.Filled.Wifi, null, tint = signalColor(net.signalBars))
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f)) {
            Text(net.ssid, color = ByhColors.Text, fontWeight = FontWeight.Medium)
            Text(
                buildString {
                    if (net.looksLikeHub) append("Backyard Hero hub · ")
                    append("${net.levelDbm} dBm · ")
                    append(if (net.frequencyMhz > 4000) "5 GHz" else "2.4 GHz")
                },
                color = ByhColors.TextDim, fontSize = 12.sp,
            )
        }
        if (net.secured) Icon(Icons.Filled.Lock, null, tint = ByhColors.TextDim, modifier = Modifier.size(16.dp))
    }
}

private fun signalColor(bars: Int) = when {
    bars >= 3 -> ByhColors.Ok
    bars == 2 -> ByhColors.Warn
    else -> ByhColors.Danger
}

@Composable
private fun JoinDialog(
    net: WifiNetworkInfo,
    onDismiss: () -> Unit,
    onJoin: (String) -> Unit,
    onOpenSettings: () -> Unit,
) {
    var password by remember { mutableStateOf(if (net.secured && net.looksLikeHub) HubDefaults.DEFAULT_PASSWORD else "") }
    var reveal by remember { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Join ${net.ssid}") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Text(
                    "The app can join this network directly (Android will ask you to confirm), " +
                        "or you can join it from Wi-Fi settings and come back.",
                    fontSize = 13.sp, color = ByhColors.TextDim,
                )
                if (net.secured) {
                    Spacer(Modifier.height(12.dp))
                    OutlinedTextField(
                        value = password,
                        onValueChange = { password = it },
                        label = { Text("Password") },
                        singleLine = true,
                        visualTransformation = if (reveal) VisualTransformation.None else PasswordVisualTransformation(),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                        trailingIcon = {
                            TextButton(onClick = { reveal = !reveal }) { Text(if (reveal) "Hide" else "Show") }
                        },
                    )
                    if (net.looksLikeHub) {
                        Text(
                            "Prefilled with the hub's default password.",
                            fontSize = 12.sp, color = ByhColors.TextDim,
                        )
                    }
                }
            }
        },
        confirmButton = {
            Button(onClick = { onJoin(password) }, enabled = !net.secured || password.length in 8..63) { Text("Join") }
        },
        dismissButton = {
            Box {
                TextButton(onClick = onOpenSettings) { Text("Wi-Fi settings") }
            }
        },
    )
}
