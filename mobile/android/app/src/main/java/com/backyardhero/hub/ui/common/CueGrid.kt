package com.backyardhero.hub.ui.common

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.ChevronLeft
import androidx.compose.material.icons.filled.ChevronRight
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Remove
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.backyardhero.hub.session.ReceiverState
import com.backyardhero.hub.ui.theme.ByhColors

/** Manual controls keep their familiar row order, independent of the board map. */
const val CUE_COLUMNS = 5

/**
 * Cue grid colored by continuity (green = connected, red = open, grey = no
 * data yet). [showCues] get a purple border, like the host's show mapping.
 * When [onCue] is set the cells are buttons.
 */
@Composable
fun CueGrid(
    receiver: ReceiverState,
    showCues: Set<Int> = emptySet(),
    enabled: Boolean = true,
    big: Boolean = false,
    onCue: ((Int) -> Unit)? = null,
) {
    val count = receiver.cueCount
    Column(verticalArrangement = Arrangement.spacedBy(if (big) 8.dp else 4.dp)) {
        for (rowStart in 1..count step CUE_COLUMNS) {
            Row(horizontalArrangement = Arrangement.spacedBy(if (big) 8.dp else 4.dp)) {
                for (target in rowStart until rowStart + CUE_COLUMNS) {
                    Box(Modifier.weight(1f)) {
                        if (target <= count) {
                            CueCell(
                                target = target,
                                continuity = receiver.hasContinuity(target),
                                inShow = target in showCues,
                                enabled = enabled,
                                big = big,
                                onClick = onCue?.let { { it(target) } },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun CueCell(
    target: Int,
    continuity: Boolean?,
    inShow: Boolean,
    enabled: Boolean,
    big: Boolean,
    onClick: (() -> Unit)?,
) {
    val dot = when (continuity) {
        true -> ByhColors.Ok
        false -> ByhColors.Danger
        null -> ByhColors.TextDim
    }
    val shape = RoundedCornerShape(if (big) 10.dp else 6.dp)
    var m = Modifier
        .fillMaxWidth()
        .heightIn(min = if (big) 48.dp else 0.dp)
        .aspectRatio(if (big) 1.1f else 1.6f)
        .background(if (onClick != null && enabled) ByhColors.SurfaceHigh else ByhColors.Surface, shape)
        .border(if (inShow) 2.dp else 1.dp, if (inShow) ByhColors.Purple else ByhColors.Outline, shape)
    val status = when (continuity) {
        true -> "Connected"
        false -> "Open"
        null -> "Continuity unknown"
    }
    m = m.semantics(mergeDescendants = true) { contentDescription = "Cue $target, $status" }
    if (onClick != null && enabled) m = m.clickable(role = Role.Button, onClickLabel = "Fire cue $target", onClick = onClick)
    Box(m, contentAlignment = Alignment.Center) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(if (big) 10.dp else 7.dp).background(dot, CircleShape))
            Spacer(Modifier.size(if (big) 6.dp else 4.dp))
            Text(
                "$target",
                color = if (enabled) ByhColors.Text else ByhColors.TextDim,
                fontSize = if (big) 18.sp else 12.sp,
                fontWeight = if (big) FontWeight.Bold else FontWeight.Medium,
            )
        }
    }
}

private const val PAGE_SIZE = 16

/**
 * Read-only receiver map. Native modules have 5–8 above 1–4, as on the host.
 * Bilusocn modules use consecutive rows of four. Page in pairs of native boards
 * so a receiver with many outputs costs as much to compose as a small one.
 */
@Composable
internal fun ContinuityGrid(
    count: Int,
    receiver: ReceiverState?,
    transmitOnly: Boolean,
    assigned: Set<Int>,
    onInspect: (Int) -> Unit,
) {
    if (count <= 0) return
    var page by rememberSaveable { mutableIntStateOf(0) }
    val current = page.coerceAtMost((count - 1) / PAGE_SIZE)
    val start = current * PAGE_SIZE + 1
    val end = minOf(count, start + PAGE_SIZE - 1)

    if (count > PAGE_SIZE) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = { page = current - 1 }, enabled = current > 0) {
                Icon(Icons.Filled.ChevronLeft, "Previous cues")
            }
            Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
                Text("Cues $start–$end of $count", fontSize = 13.sp)
            }
            IconButton(onClick = { page = current + 1 }, enabled = end < count) {
                Icon(Icons.Filled.ChevronRight, "Next cues")
            }
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        for (base in start..end step if (transmitOnly) 4 else 8) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                val firstRow = if (!transmitOnly && base + 4 <= end) base + 4 else base
                for (row in firstRow downTo base step 4) {
                    Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        for (target in row until row + 4) {
                            Box(Modifier.weight(1f)) {
                                if (target <= end) {
                                    ContinuityCell(
                                        target, receiver?.hasContinuity(target), transmitOnly,
                                        assigned = target in assigned, onInspect = onInspect,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ContinuityCell(
    target: Int,
    continuity: Boolean?,
    transmitOnly: Boolean,
    assigned: Boolean,
    onInspect: (Int) -> Unit,
) {
    val color = when (continuity) {
        true -> ByhColors.Ok
        false -> ByhColors.Danger
        null -> ByhColors.TextDim
    }
    val status = when {
        transmitOnly -> "Transmit only"
        continuity == true -> "Connected"
        continuity == false -> "Open"
        else -> "Continuity unknown"
    }
    val shape = RoundedCornerShape(8.dp)
    val action = if (assigned) Modifier.clickable(role = Role.Button, onClickLabel = "View assignment") {
        onInspect(target)
    } else Modifier
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp)
            .background(color.copy(alpha = 0.10f), shape)
            .border(if (assigned) 2.dp else 1.dp, if (assigned) ByhColors.Purple else ByhColors.Outline, shape)
            .semantics(mergeDescendants = true) {
                contentDescription = "Cue $target, $status" + if (assigned) ", assigned" else ""
            }
            .then(action),
        horizontalArrangement = Arrangement.Center,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (!transmitOnly) {
            Icon(
                when (continuity) {
                    true -> Icons.Filled.Check
                    false -> Icons.Filled.Close
                    null -> Icons.Filled.Remove
                }, null, tint = color, modifier = Modifier.size(14.dp),
            )
            Spacer(Modifier.size(3.dp))
        }
        Text("$target", fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
    }
}
