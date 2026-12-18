package com.backyardhero.hub

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.core.content.ContextCompat
import com.backyardhero.hub.ui.MainScreen
import com.backyardhero.hub.ui.theme.ByhTheme

class MainActivity : ComponentActivity() {
    private val vm: AppViewModel by viewModels()

    // HubLinkService runs either way; this only lets its notification show,
    // so the operator can see the phone is holding the link with the screen off.
    private val notificationPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        setContent {
            ByhTheme {
                MainScreen(vm)
            }
        }
    }
}
