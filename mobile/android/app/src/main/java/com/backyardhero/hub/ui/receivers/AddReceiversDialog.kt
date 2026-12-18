package com.backyardhero.hub.ui.receivers

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.backyardhero.hub.proto.BscFire
import com.backyardhero.hub.ui.theme.ByhColors

@Composable
internal fun AddReceiversDialog(
    onDismiss: () -> Unit,
    onAddNative: (List<String>) -> Unit,
    onAddBilusocn: (Int) -> Unit,
) {
    var bilusocn by rememberSaveable { mutableStateOf(false) }
    var text by rememberSaveable { mutableStateOf("RX") }
    var zoneText by rememberSaveable { mutableStateOf("1") }
    val parsed = remember(text) { parseIdentList(text) }
    val zone = zoneText.toIntOrNull()?.takeIf { it in BscFire.ZONE_MIN..BscFire.ZONE_MAX }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(if (bilusocn) "Add Bilusocn zone" else "Add receivers") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TextButton(onClick = { bilusocn = false }) {
                        Text("Receiver", color = if (!bilusocn) ByhColors.Accent else ByhColors.TextDim)
                    }
                    TextButton(onClick = { bilusocn = true }) {
                        Text("Bilusocn", color = if (bilusocn) ByhColors.Accent else ByhColors.TextDim)
                    }
                }
                if (!bilusocn) {
                    OutlinedTextField(
                        value = text,
                        onValueChange = { text = it },
                        label = { Text("Receiver IDs") },
                        isError = parsed.isEmpty() && text.isNotBlank() && text != "RX",
                        supportingText = { Text("Use RX12 or RX1-RX8. Up to 64 at once.") },
                        singleLine = true,
                    )
                    if (parsed.isNotEmpty()) {
                        Text(parsed.joinToString(limit = 8), color = ByhColors.TextDim, fontSize = 12.sp)
                    }
                } else {
                    OutlinedTextField(
                        value = zoneText,
                        onValueChange = { zoneText = it.filter { ch -> ch.isDigit() }.take(3) },
                        label = { Text("Zone") },
                        supportingText = { Text("1–${BscFire.ZONE_MAX}. Twelve cues, fired over 433 MHz.") },
                        singleLine = true,
                    )
                }
            }
        },
        confirmButton = {
            if (!bilusocn) {
                Button(onClick = { onAddNative(parsed) }, enabled = parsed.isNotEmpty()) { Text("Add ${parsed.size}") }
            } else {
                Button(onClick = { zone?.let(onAddBilusocn) }, enabled = zone != null) { Text("Add zone") }
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}
