; Backyard Hero: NSIS hooks for electron-builder 25.1.x (see T12 in
; docs/host_runtime_tasks).
;
; The stock "is the app running?" check only looks for "Backyard Hero.exe"
; by image name. The app's Python services (python.exe), ffplay and esptool
; run from the install folder too, and a leftover one keeps files open, so
; the update or uninstall fails with "Can't rename ... old-install".
;
; byhStopInstallDirProcesses stops every process whose executable lives
; under $INSTDIR, except the app itself (the stock check handles that, with
; its prompt) and the uninstaller. It filters by full path, never by name
; alone, so an unrelated python.exe elsewhere is never touched. It then waits
; up to about 5 s for them to exit.

!macro byhStopInstallDirProcesses
  DetailPrint "Stopping Backyard Hero services..."
  Push $0
  nsExec::Exec /TIMEOUT=20000 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command "& { $$d = '$INSTDIR\'; $$skip = @('${APP_EXECUTABLE_FILENAME}', '${UNINSTALL_FILENAME}'); function Get-Ours { Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$d, [StringComparison]::OrdinalIgnoreCase) -and ($$skip -notcontains $$_.Name) } }; Get-Ours | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }; for ($$i = 0; ($$i -lt 10) -and (Get-Ours); $$i++) { Start-Sleep -Milliseconds 500 } }"`
  Pop $0 ; nsExec result (ignored: best effort)
  Pop $0 ; restore the caller's $0
!macroend

; Installer .onInit. $INSTDIR already holds the previous install location
; (read from the registry by initMultiUser). Only on an in-app update
; (--updated): the app has quit by then, so anything still running from the
; folder is a leftover. On a manual install the app may still be running a
; show; the stock check asks before closing it, and the services exit with it.
!macro customInit
  ${if} ${isUpdated}
    !insertmacro byhStopInstallDirProcesses
  ${endIf}
!macroend

; Uninstaller .onInit, which an update also runs (from the previously
; installed version). By now the stock check has closed the app itself.
!macro customUnInit
  !insertmacro byhStopInstallDirProcesses
!macroend
