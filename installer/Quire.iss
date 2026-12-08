; ============================================================
;  Quire 安装程序（Inno Setup 7）
;
;  编译：  "D:\Inno Setup 7\ISCC.exe" installer\Quire.iss
;  产物：  dist-installer\Quire-0.1.7-setup-x64.exe
;
;  前提：  先跑 `npx tauri build --no-bundle`，产出
;          src-tauri\target\release\vellora-tauri.exe
;
;  装到 {localappdata}\Programs\Quire（与 Tauri NSIS 的 currentUser 一致，
;  不弹 UAC）。只带一个 exe：主程序静态链接，不依赖 vellora_tauri_lib.dll，
;  也不能带 portable.txt —— 那会让设置写进安装目录。
; ============================================================

#define AppName      "Quire"
#define AppVersion   "0.1.7"
#define AppVerFour   "0.1.7.0"
#define AppPublisher "mirad-tech"
#define AppUrl       "https://github.com/mirad-tech/vellora"
#define AppExeName   "Quire.exe"
#define SourceExe    "..\src-tauri\target\release\vellora-tauri.exe"

[Setup]
AppId={{785BF335-C359-4778-803B-B619C1BCF69B}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL={#AppUrl}
AppSupportURL={#AppUrl}
AppUpdatesURL={#AppUrl}
VersionInfoVersion={#AppVerFour}
VersionInfoDescription={#AppName} Setup
VersionInfoCompany={#AppPublisher}
VersionInfoProductName={#AppName}
VersionInfoProductVersion={#AppVerFour}
DefaultDirName={localappdata}\Programs\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
LicenseFile=..\LICENSE
OutputDir=..\dist-installer
OutputBaseFilename={#AppName}-{#AppVersion}-setup-x64
SetupIconFile=..\src-tauri\icons\icon.ico
UninstallDisplayIcon={app}\{#AppExeName}
UninstallDisplayName={#AppName} {#AppVersion}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=lowest
ShowLanguageDialog=auto
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "{#SourceExe}"; DestDir: "{app}"; DestName: "{#AppExeName}"; Flags: ignoreversion

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppExeName}"
Name: "{group}\{cm:UninstallProgram,{#AppName}}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExeName}"; Description: "{cm:LaunchProgram,{#AppName}}"; Flags: nowait postinstall skipifsilent

[Code]
const
  WebView2ClientKey = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
  CRLF = #13#10;

function ReadWebView2Version(RootKey: Integer; const SubKey: String): String;
var
  Value: String;
begin
  Result := '';
  if RegQueryStringValue(RootKey, SubKey, 'pv', Value) then
    Result := Value;
end;

function WebView2Version: String;
begin
  Result := ReadWebView2Version(HKLM, 'SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\' + WebView2ClientKey);
  if Result = '' then
    Result := ReadWebView2Version(HKLM, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\' + WebView2ClientKey);
  if Result = '' then
    Result := ReadWebView2Version(HKCU, 'Software\Microsoft\EdgeUpdate\Clients\' + WebView2ClientKey);
end;

function InitializeSetup(): Boolean;
var
  Ver: String;
begin
  Result := True;
  Ver := WebView2Version;
  if (Ver = '') or (Ver = '0.0.0.0') then
  begin
    if MsgBox('没有检测到 Microsoft Edge WebView2 运行时。' + CRLF + CRLF +
              'Quire 的界面由 WebView2 渲染，缺少它时启动后只会看到空白窗口。' + CRLF +
              'Windows 11 与多数 Windows 10 已经预装；本机若确实没有，请先从微软官网安装 WebView2 Evergreen Runtime，再装 Quire。' + CRLF + CRLF +
              '仍要继续安装吗？', mbConfirmation, MB_YESNO) = IDNO then
      Result := False;
  end;
end;
