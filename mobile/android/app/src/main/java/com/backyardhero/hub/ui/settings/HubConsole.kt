package com.backyardhero.hub.ui.settings

import android.os.Build
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Clear
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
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
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.backyardhero.hub.session.LogLine
import com.backyardhero.hub.ui.theme.ByhColors
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

internal enum class LogFilter(val title: String) {
    ALL("All"), ISSUES("Issues"), SENT("Sent"), RECEIVED("Received"), TRACE("RF trace")
}

// Includes the same failed-delivery, missing ACK and queue warnings highlighted
// by the host RF trace viewer, plus the hub's structured and legacy errors.
private val problem = Regex(
    """^(?:ERR|TX ERR|WARN|C[?V]|TR [De] )|"type"\s*:\s*"hub_warn"|"ok"\s*:\s*false""" +
        """| (?:ok=0\b|ack=0/|(?:empty|loadFail)=[1-9])|unknown-ident"""
)

private fun LogLine.hasIssue() =
    if (outbound) text.startsWith("(not sent)") else problem.containsMatchIn(text)

internal fun filterLog(rows: List<LogLine>, filter: LogFilter, rawQuery: String): List<LogLine> {
    val query = rawQuery.trim()
    if (query.isEmpty() && filter == LogFilter.ALL) return rows
    return rows.filter { row ->
        val matches = when (filter) {
            LogFilter.ALL -> true
            LogFilter.ISSUES -> row.hasIssue()
            LogFilter.SENT -> row.outbound
            LogFilter.RECEIVED -> !row.outbound
            LogFilter.TRACE -> row.text.startsWith("TR ")
        }
        matches && (query.isEmpty() || row.text.contains(query, ignoreCase = true))
    }
}

private fun LogLine.display(time: DateTimeFormatter) =
    "${time.format(Instant.ofEpochMilli(atMs))} ${if (outbound) "TX" else "RX"}  $text"

@Composable
internal fun HubConsole(log: StateFlow<List<LogLine>>) {
    var query by remember { mutableStateOf("") }
    var filter by remember { mutableStateOf(LogFilter.ALL) }
    var snapshot by remember { mutableStateOf<List<LogLine>?>(null) }
    // The session publishes immutable snapshots. Pausing drops the subscription
    // without affecting the hub, and preserves the exact list even as the ring rolls.
    val rows = snapshot ?: log.collectAsStateWithLifecycle().value
    val currentRows by rememberUpdatedState(rows)
    val shown = remember(rows, query, filter) { filterLog(rows, filter, query) }
    val time = remember { DateTimeFormatter.ofPattern("HH:mm:ss.SSS", Locale.US).withZone(ZoneId.systemDefault()) }
    val list = rememberLazyListState()
    val scope = rememberCoroutineScope()

    LaunchedEffect(list) {
        list.interactionSource.interactions.collect {
            if (it is DragInteraction.Start && snapshot == null) snapshot = currentRows
        }
    }
    LaunchedEffect(query, filter, shown.isEmpty()) {
        if (shown.isNotEmpty()) list.scrollToItem(0)
    }

    Column(Modifier.fillMaxSize().padding(horizontal = 16.dp, vertical = 8.dp)) {
        OutlinedTextField(
            value = query,
            onValueChange = { query = it },
            label = { Text("Search console") },
            leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
            trailingIcon = {
                if (query.isNotEmpty()) {
                    IconButton(onClick = { query = "" }) {
                        Icon(Icons.Filled.Clear, contentDescription = "Clear search")
                    }
                }
            },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            LogFilter.entries.forEach { option ->
                FilterChip(
                    selected = option == filter,
                    onClick = { filter = option },
                    label = { Text(option.title) },
                    colors = FilterChipDefaults.filterChipColors(
                        selectedContainerColor = ByhColors.SurfaceHigh,
                        selectedLabelColor = ByhColors.Accent,
                    ),
                )
            }
        }
        Box(
            Modifier.fillMaxWidth().weight(1f)
                .background(ByhColors.Background, RoundedCornerShape(12.dp)).padding(10.dp),
            contentAlignment = Alignment.Center,
        ) {
            if (shown.isEmpty()) {
                val emptyMessage = when {
                    filter == LogFilter.TRACE && query.isBlank() -> "No RF traces received from the dongle."
                    rows.isEmpty() -> "No messages yet"
                    else -> "No matching messages"
                }
                Text(emptyMessage, color = ByhColors.TextDim)
            } else {
                // Index zero is the newest line, so the tail follows automatically
                // even after the buffer reaches capacity. Format visible rows only.
                LazyColumn(
                    state = list,
                    reverseLayout = true,
                    modifier = Modifier.fillMaxSize(),
                    verticalArrangement = Arrangement.spacedBy(6.dp, Alignment.Bottom),
                ) {
                    items(shown.size) { index ->
                        val line = shown[shown.lastIndex - index]
                        Text(
                            remember(line) { line.display(time) },
                            color = when {
                                remember(line) { line.hasIssue() } -> ByhColors.Warn
                                line.outbound -> ByhColors.Info
                                else -> ByhColors.Text
                            },
                            fontSize = 12.sp,
                            lineHeight = 17.sp,
                            fontFamily = FontFamily.Monospace,
                        )
                    }
                }
            }
        }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                "${if (snapshot == null) "Live" else "Paused"} · ${shown.size} of ${rows.size}",
                color = if (snapshot == null) ByhColors.TextDim else ByhColors.Warn,
                fontSize = 13.sp,
                modifier = Modifier.weight(1f),
            )
            TextButton(onClick = {
                if (snapshot == null) snapshot = rows
                else scope.launch {
                    if (shown.isNotEmpty()) list.scrollToItem(0)
                    snapshot = null
                }
            }) { Text(if (snapshot == null) "Pause log" else "Resume log") }
            CopyLogButton(shown, time)
        }
    }
}

@Composable
private fun CopyLogButton(rows: List<LogLine>, time: DateTimeFormatter) {
    val clipboard = LocalClipboardManager.current
    val context = LocalContext.current
    IconButton(
        enabled = rows.isNotEmpty(),
        onClick = {
            // Android's clipboard uses Binder. Leave ample headroom for its parcel.
            if (rows.sumOf { it.text.length + 18 } > 200_000) {
                Toast.makeText(context, "Filter to fewer lines before copying.", Toast.LENGTH_SHORT).show()
            } else try {
                clipboard.setText(AnnotatedString(rows.joinToString("\n") { it.display(time) }))
                if (Build.VERSION.SDK_INT < 33) {
                    Toast.makeText(context, "Copied ${rows.size} lines", Toast.LENGTH_SHORT).show()
                }
            } catch (_: SecurityException) {
                Toast.makeText(context, "Clipboard access is restricted.", Toast.LENGTH_SHORT).show()
            }
        },
    ) {
        Icon(Icons.Filled.ContentCopy, contentDescription = "Copy matching messages")
    }
}
