!define DOMIOS_INSTALLER_HOOK_DIR "${__FILEDIR__}"

!macro DomiosInstallerEvidence STAGE
  Push $9
  ClearErrors
  FileOpen $9 "$TEMP\Domios-installer.log" a
  ${IfNot} ${Errors}
    FileSeek $9 0 END
    FileWrite $9 "stage=${STAGE} version=${VERSION} installer=$EXEPATH root=$INSTDIR$\r$\n"
    FileClose $9
  ${EndIf}
  ClearErrors
  Pop $9
!macroend

!macro DomiosMeshFirewall OPERATION
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\installer\account-mesh-firewall.ps1" -Operation ${OPERATION} -ServerProgram "$INSTDIR\domios-server\domios-server.exe"'
  Pop $0
  ${If} $0 != 0
    DetailPrint "Account mesh firewall setup returned $0. Installation continues; Tailscale access may require permission."
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro DomiosInstallerEvidence "postinstall"
!if "${BUNDLEID}" != "com.domios.dev.updater"
  !insertmacro DomiosMeshFirewall Ensure
!endif
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro DomiosInstallerEvidence "preinstall"
  InitPluginsDir
  File /oname=$PLUGINSDIR\installer-preflight.ps1 "${DOMIOS_INSTALLER_HOOK_DIR}\installer-preflight.ps1"
  File /oname=$PLUGINSDIR\installer-process-model.ps1 "${DOMIOS_INSTALLER_HOOK_DIR}\installer-process-model.ps1"
  File /oname=$PLUGINSDIR\installer-preflight-flow.ps1 "${DOMIOS_INSTALLER_HOOK_DIR}\installer-preflight-flow.ps1"
  File /oname=$PLUGINSDIR\installer-process-native.cs "${DOMIOS_INSTALLER_HOOK_DIR}\installer-process-native.cs"
  File /oname=$PLUGINSDIR\installer-process-capture.ps1 "${DOMIOS_INSTALLER_HOOK_DIR}\installer-process-capture.ps1"
  ; An update or silent install has nobody to press Retry, so the preflight retries a busy file once itself.
  Var /GLOBAL DomiosRetryBusy
  StrCpy $DomiosRetryBusy ""
  ${If} $UpdateMode = 1
    StrCpy $DomiosRetryBusy "-RetryBusy"
  ${EndIf}
  ${If} ${Silent}
    StrCpy $DomiosRetryBusy "-RetryBusy"
  ${EndIf}
  domios_preflight_retry:
!if "${BUNDLEID}" == "com.domios.dev.updater"
  !if "${MAINBINARYNAME}" != "domios-dev-app"
    !error "Isolated updater requires the dedicated DEV executable"
  !endif
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\installer-preflight.ps1" -InstallRoot "$INSTDIR" -Development -TargetVersion "${VERSION}" $DomiosRetryBusy'
!else
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\installer-preflight.ps1" -InstallRoot "$INSTDIR" -TargetVersion "${VERSION}" $DomiosRetryBusy'
!endif
  Pop $0
  Pop $1
  ${If} $0 != 0
    !insertmacro DomiosInstallerEvidence "preflight_refused"
    !insertmacro DomiosInstallerEvidence "preflight_reason=$\"$1$\""
    DetailPrint "$1"
    ; Abort skips .onInstSuccess, the template's only relaunch, and waits for a click in passive mode.
    ${If} $UpdateMode = 1
      ${GetOptions} $CMDLINE "/R" $R0
      ${IfNot} ${Errors}
        ${GetOptions} $CMDLINE "/ARGS" $R0
        nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" "$R0"
        !insertmacro DomiosInstallerEvidence "previous_version_relaunch_requested"
      ${EndIf}
      SetErrorLevel 2
      Quit
    ${EndIf}
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$1$\r$\n$\r$\nClose the named holder, then choose Retry to check again. Cancel leaves the installation unchanged." /SD IDCANCEL IDRETRY domios_preflight_retry
    Abort
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
!if "${BUNDLEID}" != "com.domios.dev.updater"
  ${If} $UpdateMode <> 1
    !insertmacro DomiosMeshFirewall Remove
  ${EndIf}
!endif
!macroend

