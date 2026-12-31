package com.backyardhero.hub.ui.common

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.backyardhero.hub.session.Switches
import com.backyardhero.hub.session.VirtualSwitch
import com.backyardhero.hub.ui.theme.ByhColors

/**
 * Arm / Show start / Manual fire for a base with no real switches. Draws
 * nothing for any other base. Positions are always the base's own report.
 */
@Composable
fun VirtualSwitchPanel(switches: Switches, onSet: (VirtualSwitch, Boolean) -> Unit, modifier: Modifier = Modifier) {
    val control = switches.virtual ?: return
    // A change made elsewhere while the question is open answers it.
    var confirmArm by remember(switches) { mutableStateOf(false) }

    Column(
        modifier.fillMaxWidth()
            .background(ByhColors.Surface, RoundedCornerShape(10.dp))
            .border(1.dp, if (switches.armed) ByhColors.Danger else ByhColors.Outline, RoundedCornerShape(10.dp))
            .padding(horizontal = 4.dp, vertical = 6.dp),
    ) {
        Row(Modifier.fillMaxWidth()) {
            for (switch in VirtualSwitch.entries) {
                val on = when (switch) {
                    VirtualSwitch.ARM -> switches.armed
                    VirtualSwitch.START -> switches.startEngaged
                    VirtualSwitch.MANUAL -> switches.manualEngaged
                }
                val enabled = control.allows(switch, !on)
                Column(
                    Modifier.weight(1f).heightIn(min = 64.dp)
                        .toggleable(value = on, enabled = enabled, role = Role.Switch) { next ->
                            if (switch == VirtualSwitch.ARM && next) confirmArm = true else onSet(switch, next)
                        }
                        .padding(4.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Text(switch.label, color = ByhColors.TextDim, fontSize = 13.sp, maxLines = 1)
                    Switch(
                        checked = on, onCheckedChange = null, enabled = enabled,
                        colors = SwitchDefaults.colors(checkedTrackColor = ByhColors.Danger),
                        modifier = Modifier.padding(top = 4.dp),
                    )
                }
            }
        }
        val note = when {
            control.otherDevice -> "Another device controls these switches. You can still turn Arm off."
            !control.canEnable -> "Set your own hub password in Settings, Wi-Fi, then restart the hub to use these switches."
            else -> null
        }
        note?.let { Text(it, Modifier.padding(horizontal = 10.dp, vertical = 4.dp), color = ByhColors.Warn, fontSize = 13.sp) }
    }

    if (confirmArm) {
        AlertDialog(
            onDismissRequest = { confirmArm = false },
            title = { Text("Turn Arm on?") },
            text = { Text("Make sure everyone is clear. All switches turn off if this device loses its connection to the hub.") },
            confirmButton = {
                TextButton(onClick = { confirmArm = false; onSet(VirtualSwitch.ARM, true) }) {
                    Text("Arm", color = ByhColors.Danger)
                }
            },
            dismissButton = { TextButton(onClick = { confirmArm = false }) { Text("Cancel") } },
        )
    }
}
