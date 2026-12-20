package com.backyardhero.hub.ui.show

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.PlaylistPlay
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.FileOpen
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Timeline
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.backyardhero.hub.AppViewModel
import com.backyardhero.hub.show.Show
import com.backyardhero.hub.ui.clock
import com.backyardhero.hub.ui.theme.ByhColors

@Composable
fun ShowLibrary(vm: AppViewModel, connected: Boolean, onOpenCues: (Show, Boolean) -> Unit) {
    val shows by vm.shows.collectAsStateWithLifecycle()
    val account by vm.cloud.account.collectAsStateWithLifecycle()
    val cloudShows by vm.cloudShows.collectAsStateWithLifecycle()
    val loading by vm.cloudLoading.collectAsStateWithLifecycle()
    val downloading by vm.cloudDownloading.collectAsStateWithLifecycle()
    val error by vm.cloudError.collectAsStateWithLifecycle()
    val message by vm.libraryMessage.collectAsStateWithLifecycle()
    val importing by vm.importing.collectAsStateWithLifecycle()
    val replacement by vm.replacement.collectAsStateWithLifecycle()
    var signingIn by remember { mutableStateOf(false) }
    var confirmDelete by remember { mutableStateOf<Show?>(null) }
    var cloud by rememberSaveable { mutableStateOf(false) }
    var query by rememberSaveable { mutableStateOf("") }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) {
            cloud = false
            query = ""
            vm.importShow(uri)
        }
    }
    val results = remember(shows, query) {
        val term = query.trim()
        if (term.isEmpty()) shows else shows.filter { show ->
            show.name.contains(term, ignoreCase = true) || show.id.toString() == term ||
                show.receivers.any { it.contains(term, ignoreCase = true) } ||
                show.receiverLabels.values.any { it.contains(term, ignoreCase = true) }
        }
    }

    Column(Modifier.fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("Shows", Modifier.weight(1f), fontSize = 24.sp, fontWeight = FontWeight.Bold)
            Button(
                onClick = { picker.launch(arrayOf("application/json", "text/plain", "*/*")) },
                enabled = !importing,
            ) {
                Icon(Icons.Filled.FileOpen, null)
                Spacer(Modifier.width(6.dp))
                Text(if (importing) "Importing…" else "Import")
            }
        }
        if (vm.cloud.configured) {
            Row(Modifier.padding(horizontal = 16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilterChip(!cloud, { cloud = false }, { Text("On phone · ${shows.size}") })
                FilterChip(cloud, { cloud = true }, { Text("Cloud") })
            }
        }
        key(cloud) {
            LazyColumn(
                Modifier.fillMaxSize(),
                contentPadding = PaddingValues(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (cloud) {
                    cloudShowsSection(
                        configured = vm.cloud.configured, account = account, cloudShows = cloudShows,
                        localShows = shows, loading = loading, downloading = downloading, error = error,
                        onSignIn = { signingIn = true }, onSignOut = vm::cloudSignOut,
                        onRefresh = vm::refreshCloudShows, onDownload = vm::downloadCloudShow,
                    )
                } else {
                    message?.let {
                        item {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(it, Modifier.weight(1f), color = ByhColors.Text)
                                IconButton(onClick = vm::clearLibraryMessage) {
                                    Icon(Icons.Filled.Close, "Dismiss message")
                                }
                            }
                        }
                    }
                    if (shows.isEmpty()) {
                        item {
                            Column(
                                Modifier.fillMaxWidth().background(ByhColors.Surface, RoundedCornerShape(16.dp)).padding(20.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text("No shows on this phone", fontWeight = FontWeight.SemiBold, fontSize = 18.sp)
                                Text(
                                    "In the host Console, choose Export to app, then import the .byh.json file here." +
                                        if (vm.cloud.configured) " You can also download shows from Cloud." else "",
                                    color = ByhColors.TextDim,
                                )
                                Text("Review cue sheets and loadouts even without a hub.", color = ByhColors.Accent, fontSize = 14.sp)
                            }
                        }
                    } else {
                        item(key = "search") {
                            ShowSearch(query, { query = it }, "Show, ID or receiver")
                        }
                        if (results.isEmpty()) item { Text("No matching shows", color = ByhColors.TextDim) }
                        items(results, key = { it.storeKey }, contentType = { "local" }) { show ->
                            val updating = show.cloudId != null && show.cloudId == downloading
                            ShowRow(
                                show, connected, updating, onPreview = { onOpenCues(show, false) },
                                onLoadout = { onOpenCues(show, true) },
                                onLoad = { vm.loadFromLibrary(show) }, onDelete = { confirmDelete = show },
                            )
                        }
                    }
                }
            }
        }
    }

    if (signingIn) CloudSignInDialog({ signingIn = false }, vm::cloudSignIn)
    confirmDelete?.let { show ->
        AlertDialog(
            onDismissRequest = { confirmDelete = null },
            title = { Text("Delete ${show.name}?") },
            text = { Text("Only the copy on this phone will be removed.") },
            confirmButton = { TextButton(onClick = { vm.deleteShow(show); confirmDelete = null }) { Text("Delete") } },
            dismissButton = { TextButton(onClick = { confirmDelete = null }) { Text("Cancel") } },
        )
    }
    replacement?.let { show ->
        val existing = shows.firstOrNull { it.storeKey == show.storeKey }
        AlertDialog(
            onDismissRequest = { vm.resolveImport(false) },
            title = { Text("Replace show #${show.id}?") },
            text = { Text("Importing ${show.name} will replace ${existing?.name ?: "the existing show"} on this phone.") },
            confirmButton = { TextButton(onClick = { vm.resolveImport(true) }) { Text("Replace") } },
            dismissButton = { TextButton(onClick = { vm.resolveImport(false) }) { Text("Cancel") } },
        )
    }
}

@Composable
internal fun ShowSearch(query: String, onChange: (String) -> Unit, label: String) {
    OutlinedTextField(
        value = query, onValueChange = onChange, singleLine = true, modifier = Modifier.fillMaxWidth(),
        label = { Text(label) }, leadingIcon = { Icon(Icons.Filled.Search, null) },
        trailingIcon = if (query.isEmpty()) null else {
            { IconButton(onClick = { onChange("") }) { Icon(Icons.Filled.Close, "Clear search") } }
        },
    )
}

@Composable
private fun ShowRow(
    show: Show, connected: Boolean, updating: Boolean,
    onPreview: () -> Unit, onLoadout: () -> Unit, onLoad: () -> Unit, onDelete: () -> Unit,
) {
    Column(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(ByhColors.Surface)
            .clickable(onClickLabel = "Review cue sheet", onClick = onPreview)
            .padding(start = 16.dp, top = 6.dp, end = 8.dp, bottom = 6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(
                if (show.isSequence) Icons.AutoMirrored.Filled.PlaylistPlay else Icons.Filled.Timeline,
                null, tint = if (show.isSequence) ByhColors.Purple else ByhColors.Cyan,
            )
            Spacer(Modifier.width(8.dp))
            Text(show.name, Modifier.weight(1f), fontWeight = FontWeight.SemiBold, fontSize = 18.sp)
            IconButton(onClick = onDelete, enabled = !updating) {
                Icon(Icons.Filled.DeleteOutline, "Delete ${show.name}", tint = ByhColors.TextDim)
            }
        }
        Text(show.overview(), color = ByhColors.TextDim, fontSize = 14.sp)
        Text(buildString {
            append("#${show.id}")
            if (show.receivers.size == 1) append("  ·  ${show.receivers.first()}")
            else if (show.receivers.isNotEmpty()) append("  ·  ${show.receivers.size} receivers")
            if (show.bilusocnCues.isNotEmpty()) append("  ·  ${show.bilusocnCues.size} on 433 MHz")
            if (show.cloudId != null) append("  ·  Cloud copy")
        }, color = ByhColors.TextDim, fontSize = 13.sp)
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            TextButton(onClick = onPreview) { Text("Cue sheet") }
            TextButton(onClick = onLoadout) { Text("Loadout") }
            Spacer(Modifier.weight(1f))
            if (connected) Button(onClick = onLoad, enabled = !updating) { Text(if (updating) "Updating…" else "Load") }
        }
    }
}

internal fun Show.overview(): String {
    val kind = if (isSequence) "Sequence  ·  ${steps.size} ${if (steps.size == 1) "step" else "steps"}"
    else "Timeline  ·  ${clock(maxOf(lastCueMs, (durationSec * 1000).toLong()))}"
    return "$kind  ·  ${cues.size} ${if (cues.size == 1) "cue" else "cues"}"
}
