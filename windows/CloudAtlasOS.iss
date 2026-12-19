; Installer of the Windows shell. Built in GitHub Actions from the folder "out" (see .github/workflows/windows.yml).
; Installs for the current user only, so no administrator rights are needed.

; Bump this when the Windows shell changes. The installer file is named <AppVersion>L<run number of the Actions run>.
#define AppVersion "1.0.0"

[Setup]
AppId={{EBFFDA08-92B3-43F5-8B9F-F6259AB11E75}
AppName=Cloud Atlas OS
AppVersion={#AppVersion}
DefaultDirName={autopf}\Cloud Atlas OS
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
SetupIconFile=app.ico
UninstallDisplayIcon={app}\CloudAtlasOS.exe
OutputDir=..\setup
OutputBaseFilename=CloudAtlasOS-Setup-{#AppVersion}L{#RunNumber}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
; The app holds this mutex while it runs (Program.cs), so Setup and Uninstall ask to close it first.
AppMutex=CloudAtlasOS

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

[Code]
var
  { True if the person chose to remove the data of the app as well, including the private key. }
  DeleteAllData: Boolean;

{ Asks before anything is removed. Returning False cancels the uninstall. }
function InitializeUninstall(): Boolean;
var
  Answer: Integer;
begin
  Answer := TaskDialogMsgBox(
    'Did you save your private key?',
    'You find it in the app: tap your location ring, open Profile, then "Back up private key". ' +
    'Without it you cannot restore your identity on another device.',
    mbConfirmation,
    MB_YESNOCANCEL, [
     'Yes, delete everything' + #13#10 + 'Program, data and your private key are removed.',
     'The app does not open' + #13#10 + 'Program and downloaded app are removed; your key and data stay.',
     'No, I have to go back to the app'],
    0);
  DeleteAllData := (Answer = IDYES);
  Result := (Answer = IDYES) or (Answer = IDNO);
end;

{ Runs after the program files are gone. The data folder is the one of Updater.cs; the key lives in its folder "webview". }
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Data: String;
begin
  if CurUninstallStep <> usPostUninstall then Exit;
  Data := ExpandConstant('{localappdata}\CloudAtlasOS');
  if DeleteAllData then
    DelTree(Data, True, True, True)
  else
  begin
    DelTree(Data + '\app', True, True, True);
    DeleteFile(Data + '\diagnose.txt');
  end;
end;
