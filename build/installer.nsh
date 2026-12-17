; Windows 安装向导：中文界面，有欢迎页和完成页（左侧图是 build/installerSidebar.bmp）。
; 总是只给当前用户安装，不问“为谁安装”，也不需要管理员权限——和以前的一键安装装在同一个位置，
; 老版本能直接覆盖升级。自动更新时是静默安装，不显示这些页面。

!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

; 第一次安装默认装到 D:\WAswitch\app（shen 2026-10-29）。
; 程序必须在 app 子文件夹里：卸载程序每次更新、卸载时都会清空安装文件夹，D:\WAswitch 里还放着译文，不能直接装在那里。
; 只在第一次安装时选：注册表里已经有安装位置（更新、重装、老电脑）或命令行给了 /D= 就不动，更新原地装，老电脑程序不挪。
; D:\WAswitch\app 里已经有别的 Windows 用户装的程序也不用（同一台电脑几个用户各装各的）。
; D 盘要是本机硬盘（GetDriveType = 3，U 盘 2、网络盘 4、光驱 5 都不用），并且能建文件夹、能写文件，否则用默认位置。
; 判断 D 盘可用的同时建好 D:\WAswitch：软件靠这个文件夹存在才把译文放 D 盘，自己不建。
; 打包卸载程序的那一遍也会展开这个宏，那一遍没有用到这些函数，NSIS 的「函数没用到」警告会被当成错误，所以只在安装程序里定义
!macro customHeader
!ifndef BUILD_UNINSTALLER
  !include "WordFunc.nsh"
  Function WASwitchDFixed
    Push $1
    StrCpy $1 "0"
    System::Call 'kernel32::GetDriveTypeW(w "D:\") i .r0'
    ${if} $0 == 3
      CreateDirectory "D:\WAswitch"
      ClearErrors
      FileOpen $0 "D:\WAswitch\.setup-probe" w
      ${ifNot} ${Errors}
        FileClose $0
        Delete "D:\WAswitch\.setup-probe"
        StrCpy $1 "1"
      ${endif}
    ${endif}
    StrCpy $0 $1 ; 结果放 $0（"1" 可用）；调用的人自己保存 $0
    Pop $1
  FunctionEnd

  Function WASwitchPickDir
    Push $0
    Push $1
    ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${if} $0 == ""
      ReadRegStr $0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${endif}
    ${if} $0 == ""
      !insertmacro GetDParameter $0
    ${endif}
    ${if} $0 == ""
      Call WASwitchDFixed
      ; 自己的注册表里没装过，D:\WAswitch\app 里却已经有程序：是这台电脑另一个 Windows 用户装的。
      ; 装进去会覆盖它，以后卸载还会把它删掉，所以用默认位置（%LOCALAPPDATA%\Programs\WAswitch）
      ${if} $0 == "1"
        ${ifNot} ${FileExists} "D:\WAswitch\app\WAswitch.exe"
          StrCpy $INSTDIR "D:\WAswitch\app"
        ${endif}
      ${endif}
    ${endif}
    Pop $1
    Pop $0
  FunctionEnd

  ; 不往回装：电脑上已经装着比这个安装包新的版本时，不安装，直接打开已经装好的 WAswitch 然后退出，不弹窗、不显示向导。
  ; 有人把旧安装包当成软件图标反复双击，每次都会关掉正在用的新版、装回旧版，再等自动更新升回去。
  ; 要在关软件、卸载旧版之前判断，所以放在 customInit 最前面。自动更新（--updated）不走这里；版本一样照常安装（修复）；
  ; 注册表里的版本号读不到、不是只有数字和点，或者登记的位置里已经没有程序，都当作没有更新的版本，照常安装。
  Function WASwitchNoDowngrade
    ${if} ${isUpdated}
      Return
    ${endif}
    Push $0
    Push $1
    Push $2
    Push $3
    ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ReadRegStr $1 HKCU "${UNINSTALL_REGISTRY_KEY}" DisplayVersion
    ${if} $0 == ""
      ReadRegStr $0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
      ReadRegStr $1 HKLM "${UNINSTALL_REGISTRY_KEY}" DisplayVersion
    ${endif}
    ; $2 = "1" 表示已装的更新
    StrCpy $2 "0"
    ${if} $0 != ""
    ${andIf} $1 != ""
    ${andIf} ${FileExists} "$0\${APP_EXECUTABLE_FILENAME}"
      ; 只认数字和点：去掉这些字符后应当什么都不剩
      ${WordReplace} "$1" "." "" "+" $3
      ${for} $2 0 9
        ${WordReplace} "$3" "$2" "" "+" $3
      ${next}
      StrCpy $2 "0"
      ${if} $3 == ""
        ${VersionCompare} "$1" "${VERSION}" $3
        ${if} $3 == 1
          StrCpy $2 "1"
        ${endif}
      ${endif}
    ${endif}
    ${if} $2 == "1"
      ; 软件开着时这只是把它的窗口叫到前面（main.js 的 second-instance），没开就启动
      ${StdUtils.ExecShellAsUser} $3 "$0\${APP_EXECUTABLE_FILENAME}" "open" ""
      Quit
    ${endif}
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd

  ; 向导里「为谁安装」页之后会把 $INSTDIR 重置回默认位置，所以在它后面再选一次；这一页不显示（Abort）
  Function WASwitchDirPage
    Call WASwitchPickDir
    Abort
  FunctionEnd
!endif
!macroend

; 静默安装（/S，包括自动更新）没有页面，在这里选。initMultiUser 已经跑过。
; 先看是不是往回装（WASwitchNoDowngrade）：这时还没有关软件，也没有显示任何页面。
!macro customInit
  Call WASwitchNoDowngrade
  Call WASwitchPickDir
!macroend

!macro customPageAfterChangeDir
  Page custom WASwitchDirPage
!macroend

; 老电脑自动更新到这一版时也建 D:\WAswitch，软件靠它判断译文能不能放 D 盘
; 手动安装（不是自动更新）时把安装包自己的完整路径记在 installed-from.txt 里，软件装好后靠它把用过的安装包删掉。
; 用带 BOM 的 UTF-16LE 写，用户文件夹名里有中文也不会坏。自动更新不写；卸载、重装时会跟着安装文件夹一起清掉。
!macro customInstall
  Push $0
  Call WASwitchDFixed
  ${ifNot} ${isUpdated}
    ClearErrors
    FileOpen $0 "$INSTDIR\installed-from.txt" w
    ${ifNot} ${Errors}
      FileWriteWord $0 0xFEFF
      FileWriteUTF16LE $0 "$EXEPATH"
      FileClose $0
    ${endif}
  ${endif}
  Pop $0
!macroend

!macro customWelcomePage
  !define MUI_WELCOMEPAGE_TITLE "欢迎安装 WAswitch"
  !define MUI_WELCOMEPAGE_TEXT "在一个窗口里同时登录多个 WhatsApp 账号，每个号互相隔离、各走各的代理。$\r$\n$\r$\n安装只要几秒钟，不需要管理员权限。已经装过旧版本的话，账号、聊天记录和设置都会保留。$\r$\n$\r$\n点「下一步」开始安装。"
  !insertmacro MUI_PAGE_WELCOME
!macroend

!macro customFinishPage
  Function StartApp
    ${if} ${isUpdated}
      StrCpy $1 "--updated"
    ${else}
      StrCpy $1 ""
    ${endif}
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
  FunctionEnd

  !define MUI_FINISHPAGE_TITLE "WAswitch 已经装好了"
  !define MUI_FINISHPAGE_TEXT "桌面和开始菜单里都有 WAswitch。$\r$\n$\r$\n以后有新版本会在后台自动下载并更新。"
  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_TEXT "现在打开 WAswitch"
  !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !insertmacro MUI_PAGE_FINISH
!macroend
