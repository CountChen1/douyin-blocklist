' One-click launcher: reuse a running server, otherwise start the bundled node in the
' background, wait until the port answers, then open the browser. No console window.
Option Explicit
Dim fso, sh, base, nodeExe, logFile, i, http, cmd, q

Set fso = CreateObject("Scripting.FileSystemObject")
Set sh  = CreateObject("WScript.Shell")
q = Chr(34)

base = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = base

If Not fso.FolderExists(base & "\data") Then fso.CreateFolder base & "\data"
logFile = base & "\data\server.log"

Function SiteUp()
  Dim hp, ok
  ok = False
  On Error Resume Next
  Set hp = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  hp.setTimeouts 500, 500, 1000, 1000
  hp.open "GET", "http://localhost:3000/", False
  hp.send
  If Err.Number = 0 Then ok = True
  Err.Clear
  On Error GoTo 0
  SiteUp = ok
End Function

If SiteUp() Then
  sh.Run "http://localhost:3000", 1, False
  WScript.Quit 0
End If

nodeExe = base & "\runtime\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node"

cmd = "cmd /c " & q & q & nodeExe & q & " server.js >> " & q & logFile & q & " 2>&1" & q
sh.Run cmd, 0, False

For i = 1 To 40
  WScript.Sleep 500
  If SiteUp() Then Exit For
Next

If SiteUp() Then
  sh.Run "http://localhost:3000", 1, False
Else
  MsgBox "站点没起来。" & vbCrLf & vbCrLf & _
    "先看这个文件最后几行：" & vbCrLf & logFile & vbCrLf & vbCrLf & _
    "常见原因：runtime\node.exe 被杀毒软件删了，或者 3000 端口被别的程序占用。", _
    vbExclamation, "抖音避雷列表"
End If