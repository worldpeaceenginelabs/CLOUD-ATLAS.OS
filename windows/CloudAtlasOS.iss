; Installer of the Windows shell. Built in GitHub Actions from the folder "out" (see .github/workflows/windows.yml).
; Installs for the current user only, so no administrator rights are needed.

[Setup]
AppId={{EBFFDA08-92B3-43F5-8B9F-F6259AB11E75}
AppName=Cloud Atlas OS
AppVersion=1.0.0
DefaultDirName={autopf}\Cloud Atlas OS
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
SetupIconFile=app.ico
UninstallDisplayIcon={app}\CloudAtlasOS.exe
OutputDir=..\setup
OutputBaseFilename=CloudAtlasOS-Setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "..\out\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion

[Icons]
Name: "{autoprograms}\Cloud Atlas OS"; Filename: "{app}\CloudAtlasOS.exe"
Name: "{autodesktop}\Cloud Atlas OS"; Filename: "{app}\CloudAtlasOS.exe"; Tasks: desktopicon

; The app writes the cloudatlasos:// link itself at every start; this entry only makes the uninstaller remove it.
[Registry]
Root: HKCU; Subkey: "Software\Classes\cloudatlasos"; Flags: uninsdeletekey

[Run]
Filename: "{app}\CloudAtlasOS.exe"; Description: "{cm:LaunchProgram,Cloud Atlas OS}"; Flags: nowait postinstall skipifsilent
