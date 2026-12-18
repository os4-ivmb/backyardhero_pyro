package com.backyardhero.hub

import android.app.Application
import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.backyardhero.hub.cloud.CloudClient
import com.backyardhero.hub.cloud.CloudException
import com.backyardhero.hub.cloud.CloudShowInfo
import com.backyardhero.hub.net.ActiveLink
import com.backyardhero.hub.net.HubClient
import com.backyardhero.hub.net.HubWifi
import com.backyardhero.hub.net.LinkMode
import com.backyardhero.hub.net.LinkState
import com.backyardhero.hub.net.UsbLink
import com.backyardhero.hub.session.HubSession
import com.backyardhero.hub.session.ShowPhase
import com.backyardhero.hub.session.ShowState
import com.backyardhero.hub.show.Show
import com.backyardhero.hub.show.ShowParseException
import com.backyardhero.hub.show.ShowParser
import com.backyardhero.hub.show.ShowStore
import java.io.File
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class AppViewModel(app: Application) : AndroidViewModel(app) {
    val wifi = HubWifi(app)
    private val wifiClient = HubClient(viewModelScope)
    private val usbLink = UsbLink(app, viewModelScope)
    val client = ActiveLink(viewModelScope, wifiClient, usbLink)
    val session = HubSession(app, viewModelScope, client)
    private val linkPrefs = app.getSharedPreferences(LINK_PREFS, Context.MODE_PRIVATE)
    private val showStore = ShowStore(File(app.filesDir, "shows"))
    val shows = showStore.shows
    private val _libraryMessage = MutableStateFlow<String?>(null)
    val libraryMessage = _libraryMessage.asStateFlow()
    private val _replacement = MutableStateFlow<Show?>(null)
    val replacement = _replacement.asStateFlow()
    private val _importing = MutableStateFlow(false)
    val importing = _importing.asStateFlow()

    /** The cloud builder account. Shows are downloaded from it into [shows]. */
    val cloud = CloudClient(app)

    /** The account's show list; null until it has been fetched. */
    private val _cloudShows = MutableStateFlow<List<CloudShowInfo>?>(null)
    val cloudShows: StateFlow<List<CloudShowInfo>?> = _cloudShows.asStateFlow()
    private val _cloudLoading = MutableStateFlow(false)
    val cloudLoading: StateFlow<Boolean> = _cloudLoading.asStateFlow()
    private val _cloudError = MutableStateFlow<String?>(null)
    val cloudError: StateFlow<String?> = _cloudError.asStateFlow()
    /** Cloud id of the show being downloaded. */
    private val _cloudDownloading = MutableStateFlow<String?>(null)
    val cloudDownloading: StateFlow<String?> = _cloudDownloading.asStateFlow()

    /** Ticks twice a second so freshness / countdowns redraw. */
    val now = flow {
        while (true) {
            emit(System.currentTimeMillis())
            delay(500)
        }
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(), System.currentTimeMillis())

    /** Sample display-only telemetry on the freshness clock. Control gates
     * and acknowledgments always read the session directly. */
    val displayedReceivers = now.map { session.receivers.value }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(), session.receivers.value)

    /** True once a hub connection has succeeded this session. */
    private val _hasConnected = MutableStateFlow(false)
    val hasConnected: StateFlow<Boolean> = _hasConnected.asStateFlow()

    init {
        wifi.start()
        session.start()
        client.setMode(LinkMode.fromStored(linkPrefs.getString(KEY_LINK_MODE, null)))
        viewModelScope.launch {
            combine(wifi.requestedNetwork, wifi.wifiNetworks) { requested, all ->
                listOfNotNull(requested) + all.filter { it != requested }
            }.collect { wifiClient.setCandidates(it) }
        }
        viewModelScope.launch {
            client.state.collect { if (it is LinkState.Connected) _hasConnected.value = true }
        }
        // Keep the session running with the screen off (see HubLinkService):
        // while a hub is linked, or a show is loaded and the link may come back.
        viewModelScope.launch {
            combine(client.state, session.show, session.stepInput) { link, show, stepInput ->
                keepAliveText(link, show, stepInput)
            }.distinctUntilChanged().collect { HubLinkService.sync(app, it) }
        }
        viewModelScope.launch(Dispatchers.IO) { showStore.initialize() }
        if (cloud.account.value != null) refreshCloudShows()
    }

    /** Returns an error message, or null on success. */
    suspend fun cloudSignIn(email: String, password: String): String? = try {
        cloud.signIn(email.trim(), password)
        refreshCloudShows()
        null
    } catch (e: CloudException) {
        e.message
    }

    private var refreshJob: Job? = null
    private var downloadJob: Job? = null

    fun cloudSignOut() {
        refreshJob?.cancel()
        downloadJob?.cancel()
        _cloudShows.value = null
        _cloudError.value = null
        viewModelScope.launch { cloud.signOut() }
    }

    fun refreshCloudShows() {
        if (_cloudLoading.value) return
        _cloudLoading.value = true
        refreshJob = viewModelScope.launch {
            try {
                _cloudShows.value = cloud.listShows()
                _cloudError.value = null
            } catch (e: CloudException) {
                _cloudError.value = e.message
                if (cloud.account.value == null) _cloudShows.value = null
            } finally {
                _cloudLoading.value = false
            }
        }
    }

    /** Download a cloud show onto this phone, replacing an earlier download of it. */
    fun downloadCloudShow(info: CloudShowInfo) {
        if (_cloudDownloading.value != null) return
        val current = session.show.value
        if (current.show?.cloudId == info.id && current.phase != ShowPhase.IDLE) {
            _cloudError.value = "Unload ${info.name} before updating it"
            return
        }
        _cloudDownloading.value = info.id
        downloadJob = viewModelScope.launch {
            try {
                val row = cloud.fetchShow(info.id)
                withContext(Dispatchers.IO) {
                    val parsed = ShowParser.parse(row.json, row.info.name)
                    if (session.show.value.show?.cloudId == row.info.id) {
                        throw CloudException("Unload the show before updating it")
                    }
                    showStore.saveCloud(parsed, row.info.id, row.info.updatedAt)
                }
                // The row may be newer than the list it was picked from.
                _cloudShows.value = _cloudShows.value?.map { if (it.id == row.info.id) row.info else it }
                _cloudError.value = null
            } catch (e: CloudException) {
                _cloudError.value = e.message
            } catch (_: IOException) {
                _cloudError.value = "Couldn’t save the show on this phone"
            } catch (e: ShowParseException) {
                _cloudError.value = "${info.name}: ${e.message}"
            } finally {
                _cloudDownloading.value = null
            }
        }
    }

    fun setLinkMode(mode: LinkMode) {
        if (mode == client.mode.value) return
        linkPrefs.edit().putString(KEY_LINK_MODE, LinkMode.stored(mode)).apply()
        _hasConnected.value = false
        if (mode == LinkMode.USB) wifi.releaseJoin()
        client.setMode(mode)
    }

    fun forgetHub() {
        _hasConnected.value = false
        when (client.mode.value) {
            LinkMode.WIRELESS -> {
                wifi.releaseJoin()
                client.reconnectWifi()
            }
            LinkMode.USB -> client.holdUsb()
        }
    }

    fun clearLibraryMessage() { _libraryMessage.value = null }

    fun importShow(uri: Uri) {
        if (_importing.value || _replacement.value != null) return
        _importing.value = true
        clearLibraryMessage()
        viewModelScope.launch(Dispatchers.IO) {
            try {
                val resolver = getApplication<Application>().contentResolver
                val name = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
                    ?.use { if (it.moveToFirst()) it.getString(0) else null }
                    ?.substringBeforeLast('.') ?: "Imported show"
                val text = resolver.openInputStream(uri)?.bufferedReader()?.use { reader ->
                    val buffer = CharArray(8192)
                    buildString {
                        while (true) {
                            val n = reader.read(buffer)
                            if (n < 0) break
                            if (length + n > MAX_IMPORT_CHARS) {
                                throw ShowParseException("File too large. Use Export to app on the host.")
                            }
                            append(buffer, 0, n)
                        }
                    }
                } ?: throw IOException()
                val show = ShowParser.parse(text, name)
                showStore.initialize()
                if (shows.value.any { it.storeKey == show.storeKey }) {
                    _replacement.value = show
                } else {
                    showStore.save(show)
                    _libraryMessage.value = "Imported ${show.name}"
                }
            } catch (e: ShowParseException) {
                _libraryMessage.value = "Import failed. ${e.message}"
            } catch (_: IOException) {
                _libraryMessage.value = "Couldn’t read or save this file"
            } catch (_: SecurityException) {
                _libraryMessage.value = "Access denied. Select the file again."
            } finally {
                _importing.value = false
            }
        }
    }

    fun resolveImport(replace: Boolean) {
        val show = _replacement.value ?: return
        _replacement.value = null
        if (replace) changeLibrary(show) {
            showStore.save(show)
            _libraryMessage.value = "Replaced the local copy with ${show.name}"
        }
    }

    fun loadFromLibrary(show: Show) {
        // The link or the selected cloud revision can change while previewing.
        if (client.state.value !is LinkState.Connected || session.show.value.show != null ||
            shows.value.none { it === show } || (show.cloudId != null && show.cloudId == _cloudDownloading.value)
        ) return
        session.loadShow(show)
    }

    fun swapLoadedReceiver(from: String, to: String) {
        val updated = session.swapLoadedReceiver(from, to) ?: return
        viewModelScope.launch(Dispatchers.IO) {
            try {
                showStore.save(updated)
            } catch (_: IOException) {
                _libraryMessage.value = "The receiver change could not be saved on this phone"
            }
        }
    }

    fun deleteShow(show: Show) = changeLibrary(show) { showStore.delete(show) }

    private fun changeLibrary(show: Show, change: () -> Unit) {
        viewModelScope.launch(Dispatchers.IO) {
            if (session.show.value.show?.storeKey == show.storeKey) {
                _libraryMessage.value = "Unload the show first"
                return@launch
            }
            try {
                change()
            } catch (_: IOException) {
                _libraryMessage.value = "Couldn’t update the library on this phone"
            }
        }
    }

    /** Notification line for [HubLinkService], or null when nothing needs keeping alive. */
    private fun keepAliveText(link: LinkState, show: ShowState, stepInput: Int): String? {
        val linked = link is LinkState.Connected || link is LinkState.Reconnecting
        if (!linked && !show.hasShowLoaded) return null
        val loaded = show.show?.takeIf { show.hasShowLoaded }
        return when {
            link !is LinkState.Connected -> "Reconnecting to the hub"
            loaded?.isSequence == true && stepInput in 5..8 ->
                "Input $stepInput fires steps with the screen off"
            loaded?.isSequence == true -> "Sequence loaded"
            loaded != null -> "Show loaded"
            else -> "Linked to ${link.label}"
        }
    }

    override fun onCleared() {
        HubLinkService.sync(getApplication(), null)
        client.close()
        wifi.stop()
        super.onCleared()
    }

    companion object {
        private const val MAX_IMPORT_CHARS = 8 * 1024 * 1024
        private const val LINK_PREFS = "hub_link"
        private const val KEY_LINK_MODE = "mode"
    }
}
