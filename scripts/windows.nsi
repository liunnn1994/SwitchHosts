Unicode true
Name "SwitchHosts"
OutFile "..\dist\SwitchHosts-Setup.exe"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\SwitchHosts"
Icon "${APPICON}"
UninstallIcon "${APPICON}"
SetCompressor /SOLID lzma
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\SwitchHosts-NSH"
!define LINK "$SMPROGRAMS\SwitchHosts.lnk"
Page directory
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles
LoadLanguageFile "${NSISDIR}\Contrib\Language files\SimpChinese.nlf"

Section
    SetOutPath "$INSTDIR"
    File "..\dist\SwitchHosts.exe"
    WriteUninstaller "$INSTDIR\Uninstall-SwitchHosts.exe"
    CreateShortcut "${LINK}" "$INSTDIR\SwitchHosts.exe"
    WriteRegStr HKCU "${KEY}" "DisplayName" "SwitchHosts"
    WriteRegStr HKCU "${KEY}" "DisplayVersion" "${VERSION}"
    WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\SwitchHosts.exe"
    WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\Uninstall-SwitchHosts.exe"'
SectionEnd

Section "Uninstall"
    Delete "$INSTDIR\SwitchHosts.exe"
    Delete "$INSTDIR\Uninstall-SwitchHosts.exe"
    Delete "${LINK}"
    DeleteRegKey HKCU "${KEY}"
    RMDir "$INSTDIR"
SectionEnd
