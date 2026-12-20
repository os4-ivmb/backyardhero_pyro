package com.backyardhero.hub.ui.show

import android.content.Context
import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.backyardhero.hub.AppViewModel
import com.backyardhero.hub.cloud.CloudException
import com.backyardhero.hub.cloud.HelperRoom
import com.backyardhero.hub.show.HelperLoadout
import com.backyardhero.hub.show.Loadout
import com.backyardhero.hub.show.Show
import com.backyardhero.hub.ui.theme.ByhColors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

@Composable
internal fun HelperSession(
    vm: AppViewModel, show: Show, plan: Loadout, revision: String, checked: Set<String>, save: (Set<String>) -> Unit,
) {
    val account by vm.cloud.account.collectAsStateWithLifecycle()
    val owner = account?.userId
    var signingIn by remember { mutableStateOf(false) }
    if (owner == null) {
        TextButton(onClick = { signingIn = true }, modifier = Modifier.padding(horizontal = 8.dp)) {
            Icon(Icons.Default.GroupAdd, null)
            Text("Create helper session", Modifier.padding(start = 8.dp))
        }
        if (signingIn) CloudSignInDialog({ signingIn = false }, vm::cloudSignIn)
        return
    }
    val storage = "$owner/${show.storeKey}"
    key(storage, revision) { SessionControls(vm, storage, show, plan, revision, checked, save, signingIn) }
    LaunchedEffect(owner) { signingIn = false }
}

@Composable
private fun SessionControls(
    vm: AppViewModel, storage: String, show: Show, plan: Loadout, revision: String,
    checked: Set<String>, save: (Set<String>) -> Unit, openOnSignIn: Boolean,
) {
    val prefs = LocalContext.current.getSharedPreferences("helper-sessions", Context.MODE_PRIVATE)
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var id by remember { mutableStateOf(prefs.getString(storage, null)) }
    var room by remember { mutableStateOf<HelperRoom?>(null) }
    var open by remember { mutableStateOf(openOnSignIn && id == null) }
    var close by remember { mutableStateOf(false) }
    var replace by remember { mutableStateOf<Set<String>?>(null) }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf("") }
    var statusError by remember { mutableStateOf<String?>(null) }
    val currentChecks by rememberUpdatedState(checked)
    val changed = remember(id, revision) { id != null && prefs.getString("$storage/revision", null) != revision }

    fun clear() {
        prefs.edit().remove(storage).remove("$storage/revision").apply()
        id = null
        room = null
        statusError = null
        open = false
        close = false
        replace = null
    }

    fun failure(e: CloudException) {
        if (e.status == 410 || e.status == 403) clear()
        message = e.message.orEmpty()
    }

    LaunchedEffect(id, lifecycle) {
        val active = id ?: return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (id == active) {
                try {
                    val status = vm.cloud.helperSession("status", buildJsonObject {
                        put("id", active)
                        put("invite", room?.link == null)
                    })
                    if (active == id) {
                        statusError = null
                        room = status.copy(link = status.link ?: room?.link, qr = status.qr ?: room?.qr)
                    }
                } catch (e: CloudException) {
                    if (active == id) {
                        if (e.status == 410 || e.status == 403) failure(e) else statusError = e.message
                    }
                }
                delay(10000)
            }
        }
    }

    fun update(action: String, password: String = "", limit: Int = 0, hours: Int = 0) {
        busy = true
        message = ""
        scope.launch {
            try {
                val payload = if (action == "create") withContext(Dispatchers.Default) {
                    HelperLoadout(plan).create(show, checked, password, limit, hours)
                } else buildJsonObject { put("id", id) }
                val result = vm.cloud.helperSession(action, payload)
                when (action) {
                    "create" -> {
                        prefs.edit().putString(storage, result.id).putString("$storage/revision", revision).apply()
                        room = result
                        id = result.id
                    }
                    "refresh" -> {
                        val next = HelperLoadout(plan).toLocal(result.checked ?: throw CloudException("Missing check data."))
                        if (next.containsAll(currentChecks)) {
                            save(next)
                            message = "Checks refreshed."
                        } else replace = next
                    }
                    "close" -> {
                        clear()
                        message = "Helper session closed."
                    }
                }
            } catch (e: CloudException) {
                failure(e)
            } catch (_: NoSuchElementException) {
                message = "The shared checklist does not match this plan."
            } finally {
                busy = false
            }
        }
    }

    val active = room
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp)) {
        if (id == null) {
            TextButton(onClick = { message = ""; open = true }) {
                Icon(Icons.Default.GroupAdd, null)
                Text("Create helper session", Modifier.padding(start = 8.dp))
            }
        } else {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    when {
                        statusError != null -> Text("Reconnecting…", color = ByhColors.Warn, fontSize = 14.sp)
                        active == null -> Text("Checking session…", fontSize = 14.sp)
                        else -> Text("Session active", color = ByhColors.Ok, fontSize = 14.sp)
                    }
                    if (active != null && statusError == null) Row(verticalAlignment = Alignment.CenterVertically) {
                        val minutes = active.minutesLeft
                        val time = if (minutes < 60) "${minutes}m" else "${minutes / 60}h ${minutes % 60}m"
                        Icon(Icons.Default.Person, "Helpers", Modifier.size(16.dp))
                        Text("${active.helpers}/${active.maxHelpers} · $time left", fontSize = 13.sp)
                    }
                }
                IconButton({ open = true }, enabled = active?.link != null) { Icon(Icons.Default.QrCode, "Share session") }
                IconButton({ update("refresh") }, enabled = !busy && !changed && active != null) {
                    Icon(Icons.Default.Refresh, "Refresh checks")
                }
                IconButton({ close = true }, enabled = !busy) { Icon(Icons.Default.Close, "Close session") }
            }
        }
        if (changed) Text("Plan changed. Close this session to share a new copy.", color = ByhColors.Warn, fontSize = 13.sp)
        statusError?.let { Text(it, color = ByhColors.Warn, fontSize = 13.sp) }
        if (!open && message.isNotEmpty()) Text(message, fontSize = 13.sp)
    }
    if (open && id == null) CreateDialog(busy, message, { open = false }) { password, limit, hours ->
        update("create", password, limit, hours)
    }
    if (open && active?.link != null) ShareDialog(active.link, active.qr) { open = false }
    if (close) AlertDialog(
        onDismissRequest = { close = false },
        title = { Text("Close helper session?") },
        text = { Text("Helpers will lose access. Refresh first to keep their latest checks.") },
        confirmButton = { TextButton({ close = false; update("close") }) { Text("Close session") } },
        dismissButton = { TextButton({ close = false }) { Text("Cancel") } },
    )
    replace?.let { next -> AlertDialog(
        onDismissRequest = { replace = null },
        title = { Text("Replace local checks?") },
        text = { Text("Some items checked on this phone are unchecked in the session. Use the session’s checks?") },
        confirmButton = { TextButton({ save(next); replace = null; message = "Checks refreshed." }) { Text("Replace checks") } },
        dismissButton = { TextButton({ replace = null }) { Text("Cancel") } },
    ) }
}

@Composable
private fun CreateDialog(
    busy: Boolean, message: String, dismiss: () -> Unit, create: (String, Int, Int) -> Unit,
) {
    var password by remember { mutableStateOf("") }
    var limit by remember { mutableStateOf("8") }
    var hours by remember { mutableStateOf("4") }
    val valid = password.trim().length >= 6 && limit.toIntOrNull() in 1..50 && hours.toIntOrNull() in 1..24
    AlertDialog(
        onDismissRequest = { if (!busy) dismiss() },
        title = { Text("Create helper session") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("Share this loadout and its current checks. Refresh to pull helper checks. Further edits on this device stay local.")
                OutlinedTextField(password, { if (it.length <= 128) password = it }, label = { Text("Session password") },
                    supportingText = { Text("Use at least 6 characters.") }, singleLine = true, enabled = !busy,
                    visualTransformation = PasswordVisualTransformation(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
                OutlinedTextField(limit, { limit = it }, label = { Text("Max helpers (1–50)") }, singleLine = true,
                    enabled = !busy, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number))
                OutlinedTextField(hours, { hours = it }, label = { Text("Timeout in hours (1–24)") }, singleLine = true,
                    enabled = !busy, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number))
                if (message.isNotBlank()) Text(message, color = ByhColors.Danger)
            }
        },
        confirmButton = { Button({ create(password, limit.toInt(), hours.toInt()) }, enabled = valid && !busy) {
            Text(if (busy) "Starting…" else "Start session")
        } },
        dismissButton = { TextButton(dismiss, enabled = !busy) { Text("Cancel") } },
    )
}

@Composable
private fun ShareDialog(link: String, qr: String?, dismiss: () -> Unit) {
    val clipboard = LocalClipboardManager.current
    var copied by remember { mutableStateOf(false) }
    val image = remember(qr) {
        qr?.let {
            val bytes = Base64.decode(it.substringAfter(','), Base64.DEFAULT)
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
        }
    }
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text("Share helper session") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("Scan to join the loadout. Give helpers the session password separately.")
                if (image != null) Image(image, "QR code for helper link", Modifier.size(210.dp))
                SelectionContainer { Text(link, fontSize = 14.sp) }
            }
        },
        confirmButton = { Button({ clipboard.setText(AnnotatedString(link)); copied = true }) {
            Text(if (copied) "Link copied" else "Copy link")
        } },
        dismissButton = { TextButton(dismiss) { Text("Done") } },
    )
}
