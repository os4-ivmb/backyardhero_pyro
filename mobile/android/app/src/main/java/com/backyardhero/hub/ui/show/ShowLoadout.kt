@file:OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)

package com.backyardhero.hub.ui.show

import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.backyardhero.hub.AppViewModel
import com.backyardhero.hub.show.*
import com.backyardhero.hub.ui.theme.ByhColors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private val rounded = RoundedCornerShape(8.dp)
private val padding = PaddingValues(horizontal = 16.dp, vertical = 8.dp)
private fun color(hex: String?) = hex?.removePrefix("#")?.takeIf { it.length == 6 }
    ?.toLongOrNull(16)?.let { Color(0xff000000L or it) } ?: ByhColors.Info

@Composable
private fun Progress(keys: List<String>, checked: Set<String>) {
    val n = keys.count { it in checked }
    val done = n > 0 && n == keys.size
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        if (done) Icon(Icons.Default.CheckCircle, "Complete", Modifier.size(16.dp), tint = ByhColors.Ok)
        Text("$n/${keys.size}", fontSize = 12.sp, color = if (done) ByhColors.Ok else ByhColors.TextDim)
    }
}

@Composable
private fun Task(row: Pick, checked: Set<String>, toggle: (String) -> Unit, stripe: String? = null) {
    val done = row.key in checked
    Row(
        Modifier.fillMaxWidth().background(if (done) ByhColors.Ok.copy(alpha = .09f) else Color.Transparent)
            .clickable { toggle(row.key) }.heightIn(min = 54.dp).padding(vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Checkbox(done, onCheckedChange = null)
        if (stripe != null) Box(Modifier.size(4.dp, 32.dp).background(color(stripe)))
        Column(Modifier.weight(1f)) {
            Text(row.title, fontWeight = FontWeight.Medium)
            if (row.note.isNotBlank()) Text(row.note, color = ByhColors.TextDim, fontSize = 13.sp)
        }
        if (row.qty > 0) Text("×${row.qty}", fontWeight = FontWeight.SemiBold, fontFamily = FontFamily.Monospace)
    }
    HorizontalDivider(color = ByhColors.Outline)
}

@Composable
private fun Heading(label: String, keys: List<String>, checked: Set<String>, expand: Boolean? = null, onClick: () -> Unit = {}) {
    Row(
        Modifier.fillMaxWidth().padding(top = 10.dp).background(ByhColors.SurfaceHigh, rounded)
            .then(if (expand != null) Modifier.clickable(onClick = onClick) else Modifier).padding(12.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(label, Modifier.weight(1f), fontWeight = FontWeight.SemiBold)
        Progress(keys, checked)
        if (expand != null) Icon(if (expand) Icons.Default.ExpandLess else Icons.Default.ExpandMore, if (expand) "Collapse" else "Expand")
    }
}

@Composable
internal fun ShowLoadout(show: Show, sheet: CueSheetIndex, vm: AppViewModel?) {
    val context = LocalContext.current
    val cols = if (LocalConfiguration.current.screenWidthDp >= 640) 2 else 1
    val prefs = remember { context.getSharedPreferences("show-loadout", Context.MODE_PRIVATE) }
    val key = show.storeKey
    var stage by rememberSaveable(key) { mutableIntStateOf(0) }
    var rack by rememberSaveable(key) { mutableIntStateOf(-1) }
    var reset by remember { mutableStateOf(false) }
    var plan by remember(show) { mutableStateOf<Loadout?>(null) }
    var checked by remember(show) { mutableStateOf(emptySet<String>()) }
    // A replacement import or a changed receiver plan starts a fresh checklist.
    val revision = remember(show) { "${show.importedAt}/${show.cues.hashCode()}/${show.loadout.hashCode()}" }
    LaunchedEffect(show) {
        val data = withContext(Dispatchers.Default) { Loadout(show) }
        checked = withContext(Dispatchers.IO) {
            if (prefs.getString("$key/revision", null) == revision)
                prefs.getStringSet(key, null).orEmpty().toSet() else emptySet()
        }
        if (rack !in -1 until data.racks.size) rack = -1
        plan = data
    }
    val data = plan ?: return CircularProgressIndicator(Modifier.padding(16.dp))
    fun save(next: Set<String>) {
        checked = next
        prefs.edit().putString("$key/revision", revision).putStringSet(key, next).apply()
    }
    val toggle: (String) -> Unit = { save(if (it in checked) checked - it else checked + it) }
    Column(Modifier.fillMaxSize()) {
        if (vm != null && vm.cloud.configured) {
            HelperSession(vm, show, data, revision, checked, ::save)
        }
        TabRow(selectedTabIndex = stage, containerColor = ByhColors.Surface) {
            listOf("Inventory", "Racks", "Receivers").forEachIndexed { i, label ->
                Tab(selected = stage == i, onClick = { stage = i }, unselectedContentColor = ByhColors.TextDim, modifier = Modifier.heightIn(min = 60.dp)) {
                    Text(label, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                    Progress(data.stages[i], checked)
                }
            }
        }
        if (stage == 1) {
            Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for (i in -1 until data.racks.size) {
                    val current = data.racks.getOrNull(i)
                    FilterChip(rack == i, { rack = i }, label = {
                        Text(current?.name ?: "Shell inventory")
                        Spacer(Modifier.width(6.dp))
                        Progress(current?.keys ?: data.shells, checked)
                    })
                }
            }
        }
        key(stage, rack) {
            var query by rememberSaveable { mutableStateOf("") }
            var expanded by rememberSaveable { mutableStateOf<String?>(null) }
            LazyColumn(Modifier.fillMaxSize(), contentPadding = padding) {
                if (stage == 0) {
                    for (warning in data.warnings) item { Text(warning, color = ByhColors.Warn, fontSize = 13.sp) }
                    if (data.inventory.isEmpty()) item { Text("No items to pack.") }
                    checklistRows(data.inventory, cols, { it.key }) { Task(it, checked, toggle) }
                } else if (stage == 1) {
                    val current = data.racks.getOrNull(rack)
                    if (current == null) {
                        if (data.kits.isEmpty()) item {
                            Text(if (show.loadout == null) "Re-export the show from the host for rack details." else "No shells assigned.")
                        }
                        for (kit in data.kits) {
                            item { Heading("${kit.name} · ${kit.shells.sumOf { it.qty }} shells", kit.keys, checked) }
                            checklistRows(kit.shells, cols, { it.key }) { Task(it, checked, toggle, kit.color) }
                        }
                    } else {
                        item { RackGrid(current, show, checked, toggle) }
                    }
                } else {
                    item { ShowSearch(query, { query = it }, "Item, cue or receiver") }
                    item { Text("Double-tap a cue or tap its checkbox to check or undo.", Modifier.padding(top = 8.dp),
                        color = ByhColors.TextDim, fontSize = 13.sp) }
                    connections(data, sheet, cols, query.trim(), expanded, { expanded = it }, checked, toggle)
                }
                item {
                    Row(Modifier.fillMaxWidth().padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text("Saved on this device", Modifier.weight(1f), color = ByhColors.TextDim, fontSize = 12.sp)
                        TextButton(onClick = { reset = true }, enabled = checked.isNotEmpty()) { Text("Reset checks") }
                    }
                }
            }
        }
    }
    if (reset) AlertDialog(onDismissRequest = { reset = false }, title = { Text("Clear all checks for this show?") },
        confirmButton = { TextButton(onClick = { save(emptySet()); reset = false }) { Text("Clear checks") } },
        dismissButton = { TextButton(onClick = { reset = false }) { Text("Cancel") } })
}

@Composable
private fun RackGrid(rack: Rack, show: Show, checked: Set<String>, toggle: (String) -> Unit) {
    if (rack.grid.isEmpty()) return Text("No positions assigned to this rack.")
    var selected by remember { mutableStateOf<Position?>(null) }
    Text("Tap for details. Double-tap to load or undo.", color = ByhColors.TextDim, fontSize = 13.sp)
    val density = LocalDensity.current
    BoxWithConstraints(Modifier.fillMaxWidth().padding(top = 10.dp)) {
        val gap = 6.dp
        val size = with(density) {
            ((maxWidth.roundToPx() + gap.roundToPx()) / rack.cols - gap.roundToPx()).toDp().coerceIn(76.dp, 146.dp)
        }
        val pitch = size + gap
        // Use the laid-out row bottoms so larger fonts and wrapped kit
        // names never move a line onto the text.
        val tracks = remember(rack) { mutableStateMapOf<Int, Float>() }
        val captions = remember(rack) { rack.captions() }
        Column(Modifier.horizontalScroll(rememberScrollState()).drawWithContent {
            drawContent()
            val step = pitch.toPx()
            for (link in rack.links) {
                if (link.path.size < 2) continue
                val points = link.path.mapNotNull { key ->
                    val col = key.substringBefore('_').toIntOrNull() ?: return@mapNotNull null
                    val y = tracks[key.substringAfter('_').toIntOrNull()] ?: return@mapNotNull null
                    Offset((col + .5f) * step - gap.toPx() / 2, y)
                }
                if (points.size != link.path.size) continue
                val stroke = color(link.color)
                val route = Path().apply {
                    moveTo(points.first().x, points.first().y)
                    points.zipWithNext().forEach { (a, b) ->
                        if (a.y != b.y) {
                            val edge = (b.x - step / 2).coerceAtLeast(2.dp.toPx())
                            lineTo(edge, a.y)
                            lineTo(edge, b.y)
                        }
                        lineTo(b.x, b.y)
                    }
                }
                drawPath(route, ByhColors.Background, style = Stroke(5.dp.toPx()))
                drawPath(route, stroke, style = Stroke(3.dp.toPx()))
                points.forEachIndexed { i, point ->
                    drawCircle(stroke, 5.dp.toPx(), point)
                    if (i > 0) drawCircle(ByhColors.Background, 3.dp.toPx(), point)
                }
            }
        }) {
            repeat(rack.rows) { y ->
                Row(horizontalArrangement = Arrangement.spacedBy(gap),
                    modifier = Modifier.height(IntrinsicSize.Min).onGloballyPositioned {
                        tracks[y] = it.positionInParent().y + it.size.height - with(density) { 10.dp.toPx() }
                    }) {
                    repeat(rack.cols) { x ->
                        val pos = "${x}_$y"
                        val cell = rack.grid[pos]
                        val done = cell?.key in checked
                        val label = gridLabel(pos)
                        val bg = if (done) ByhColors.Ok.copy(alpha = .16f) else ByhColors.SurfaceHigh
                        Column(
                            Modifier.width(size).heightIn(min = size).fillMaxHeight()
                                .background(if (cell == null) ByhColors.Surface else bg, rounded)
                                .border(1.dp, if (cell == null) ByhColors.Outline else color(cell.kit.color), rounded)
                                .then(if (cell == null) Modifier else Modifier
                                    .semantics { contentDescription = "$label ${if (done) "loaded" else "unloaded"}" }
                                    .combinedClickable(onClick = { selected = cell }, onDoubleClick = { toggle(cell.key) }))
                                .padding(start = 5.dp, end = 5.dp, top = 4.dp, bottom = 19.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                Text(label, Modifier.weight(1f), fontSize = 11.sp, color = ByhColors.TextDim)
                                if (done) Icon(Icons.Default.CheckCircle, "Loaded", Modifier.size(15.dp), tint = ByhColors.Ok)
                            }
                            if (cell != null) {
                                Text(cell.kit.name, fontSize = 13.sp, lineHeight = 16.sp, textAlign = TextAlign.Center)
                                Text(cell.number, fontWeight = FontWeight.Bold, fontSize = 14.sp)
                            }
                        }
                    }
                }
                for (lane in captions[y].orEmpty()) {
                    Row(Modifier.padding(top = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        var next = 0
                        for (span in lane) {
                            Spacer(Modifier.width(pitch * (span.first - next)))
                            val pick = span.link.pick
                            val done = pick.key in checked
                            Row(
                                Modifier.width(pitch * (span.last - span.first + 1) - gap).heightIn(min = 48.dp)
                                    .background(if (done) ByhColors.Ok.copy(alpha = .14f) else ByhColors.SurfaceHigh, rounded)
                                    .clickable { toggle(pick.key) }.padding(5.dp),
                                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center,
                            ) {
                                Checkbox(done, onCheckedChange = null)
                                Spacer(Modifier.width(5.dp))
                                Text(pick.title, fontSize = 13.sp, lineHeight = 17.sp, textAlign = TextAlign.Center)
                            }
                            Spacer(Modifier.width(gap))
                            next = span.last + 1
                        }
                    }
                }
                Spacer(Modifier.height(12.dp))
            }
        }
    }
    selected?.let { cell ->
        AlertDialog(
            onDismissRequest = { selected = null },
            title = { Text("${rack.name} · ${gridLabel(cell.pos)}") },
            text = {
                LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    item {
                        Text("${cell.kit.name} · ${cell.number}", fontWeight = FontWeight.Bold)
                        cell.kit.shells.find { it.title == cell.number }?.let { Text(it.note) }
                    }
                    items(cell.links) { link ->
                        Text(link.pick.title)
                        show.receiverLabels[link.address.substringBefore(':')]?.let { Text(it) }
                        Text(link.pick.note, color = ByhColors.TextDim)
                    }
                }
            },
            confirmButton = { TextButton(onClick = { toggle(cell.key); selected = null }) {
                Text(if (cell.key in checked) "Undo loaded" else "Mark loaded")
            } },
            dismissButton = { TextButton(onClick = { selected = null }) { Text("Close") } },
        )
    }
}

private fun <T> LazyListScope.checklistRows(rows: List<T>, cols: Int, id: (T) -> String, cell: @Composable (T) -> Unit) {
    items(rows.chunked(cols), key = { id(it.first()) }) { pair ->
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
            repeat(cols) { i -> Column(Modifier.weight(1f)) { pair.getOrNull(i)?.let { cell(it) } } }
        }
    }
}

private fun LazyListScope.connections(
    data: Loadout, sheet: CueSheetIndex, cols: Int, query: String, expanded: String?, open: (String?) -> Unit,
    checked: Set<String>, toggle: (String) -> Unit,
) {
    var any = false
    data.receivers.forEach { rx ->
        val matches = if (rx.label.contains(query, true)) rx.outputs else rx.outputs.filter { output ->
            output.target.toString() == query || output.items.any { it.name.contains(query, true) || it.detail?.contains(query, true) == true }
        }
        if (matches.isEmpty()) return@forEach
        any = true
        val active = expanded == rx.zone || query.isNotEmpty()
        item(key = "rx/${rx.zone}") { Heading(rx.label, rx.keys, checked, active) { open(if (active) null else rx.zone) } }
        if (active) {
            rx.slots?.let { slots -> item {
                Text("${rx.outputs.size} assigned · $slots planned", Modifier.padding(top = 6.dp), color = ByhColors.TextDim, fontSize = 13.sp)
            } }
            checklistRows(matches, cols, { it.key }) { output ->
                val done = output.key in checked
                Row(
                    Modifier.fillMaxWidth().background(if (done) ByhColors.Ok.copy(alpha = .09f) else Color.Transparent)
                        .combinedClickable(onClick = {}, onDoubleClick = { toggle(output.key) }).padding(vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text("C${output.target}", color = ByhColors.Accent, fontFamily = FontFamily.Monospace)
                    Column(Modifier.weight(1f)) {
                        output.items.forEach { cue ->
                            Text(cue.name.ifBlank { "Unnamed item" } + if (cue.multiple > 1) " ×${cue.multiple}" else "",
                                fontWeight = FontWeight.Medium)
                            Text(listOfNotNull(cue.itemType?.replace('_', ' '), cue.detail, sheet.position(cue)).joinToString(" · "),
                                color = ByhColors.TextDim, fontSize = 13.sp)
                        }
                    }
                    Checkbox(done, { toggle(output.key) }, Modifier.semantics { contentDescription = "Cue ${output.target}" })
                }
                HorizontalDivider(color = ByhColors.Outline)
            }
        }
    }
    if (!any) item { Text("No matching cues", Modifier.padding(vertical = 12.dp)) }
}
