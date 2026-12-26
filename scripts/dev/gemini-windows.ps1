using namespace System.Windows.Automation
param([ValidateSet('status','image','music')][string]$Action='status')
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
function Find-Control($name,$type='',$parent=$window) {
    $condition=[PropertyCondition]::new([AutomationElement]::NameProperty,$name)
    $controls=$parent.FindAll([TreeScope]::Descendants,$condition)
    $items=@(foreach ($c in $controls) {
        if (!$type -or $c.Current.ControlType.ProgrammaticName -eq "ControlType.$type") { $c }
    })
    if ($items.Count -eq 1) { return $items[0] }
}
function Wait-Control($name,$type='',$seconds=12) {
    $limit=[datetime]::UtcNow.AddSeconds($seconds)
    do {
        $c=Find-Control $name $type
        if ($c -and $c.Current.IsEnabled) { return $c }
        Start-Sleep -Milliseconds 350
    } while ([datetime]::UtcNow -lt $limit)
    throw 'control_missing'
}
function Invoke-Control($c) { $c.GetCurrentPattern([InvokePattern]::Pattern).Invoke() }
function Expand-Control($c) {
    $p=$c.GetCurrentPattern([ExpandCollapsePattern]::Pattern)
    if ($p.Current.ExpandCollapseState -ne 'Expanded') { $p.Expand() }
}
function Read-Value($c) { $c.GetCurrentPattern([ValuePattern]::Pattern).Current.Value.Trim() }
function Write-Stage($value) { [Console]::WriteLine($value) }
function Save-Result($file,$kind) {
    $limit=[datetime]::UtcNow.AddSeconds(120)
    do {
        $dlg=$window.FindFirst([TreeScope]::Children,[PropertyCondition]::new([AutomationElement]::ClassNameProperty,'#32770'))
        if ($dlg -and $dlg.Current.ProcessId -eq $app.Id) {
            $hostField=$dlg.FindFirst([TreeScope]::Descendants,[PropertyCondition]::new([AutomationElement]::AutomationIdProperty,'FileNameControlHost'))
            if ($hostField) {
                $field=$hostField.FindFirst([TreeScope]::Descendants,[PropertyCondition]::new([AutomationElement]::AutomationIdProperty,'1001'))
                if ($field) { break }
            }
        }
        Start-Sleep -Milliseconds 500
    } while ([datetime]::UtcNow -lt $limit)
    if (!$field) { throw 'dialog_missing' }
    Add-Type -Namespace Gemini -Name SaveDialog -MemberDefinition '
    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
    public static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, string text);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);'
    # WM_SETTEXT and BM_CLICK are limited to the same process's native Save As dialog.
    $original=$field.Current.Name
    $ext=[IO.Path]::GetExtension($original)
    if ($field.Current.AutomationId -ne '1001' -or
        ($kind -eq 'image' -and $original -notmatch '^Gemini_Generated_Image_[\w-]+\.(jpe?g|png|webp)$') -or
        ($kind -eq 'music' -and $ext -ne ('.'+$inputData.format))) { throw 'unexpected_filename' }
    $dest=$file+$ext
    if (Test-Path -LiteralPath $dest) { throw 'existing_file' }
    if ($field.Current.ClassName -ne 'Edit' -or !$field.Current.NativeWindowHandle -or $field.Current.ProcessId -ne $app.Id) { throw 'field_mismatch' }
    $save=$dlg.FindFirst([TreeScope]::Descendants,[AndCondition]::new(
        [PropertyCondition]::new([AutomationElement]::AutomationIdProperty,'1'),
        [PropertyCondition]::new([AutomationElement]::ClassNameProperty,'Button')))
    if (!$save -or $save.Current.ProcessId -ne $app.Id -or $save.Current.Name -ne '保存(S)') { throw 'button_mismatch' }
    $null=[Gemini.SaveDialog]::SendMessage($field.Current.NativeWindowHandle,12,0,$dest)
    Start-Sleep -Milliseconds 350
    if ($field.Current.Name -cne $dest) { throw 'save_mismatch' }
    if (![Gemini.SaveDialog]::PostMessage($save.Current.NativeWindowHandle,245,0,0)) { throw 'click_failed' }
    $limit=[datetime]::UtcNow.AddSeconds(120)
    do {
        Start-Sleep -Milliseconds 750
        if ([IO.File]::Exists($dest) -and (Get-Item -LiteralPath $dest).Length -gt 0) {
            try { [IO.File]::Move($dest,$file); return } catch [IO.IOException] {}
        }
    } while ([datetime]::UtcNow -lt $limit)
    throw 'save_timeout'
}
function Get-Digest([string]$text) {
    $sha=[Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
}
function Get-Chat {
    $docs=$window.FindAll([TreeScope]::Descendants,[PropertyCondition]::new([AutomationElement]::ControlTypeProperty,[ControlType]::Document))
    foreach ($doc in $docs) {
        $url=Read-Value $doc
        if ($url -match '^https://gemini\.google\.com/(?:u/\d+/)?app/[A-Za-z0-9_-]+') {
            return Get-Digest $Matches[0]
        }
    }
}
function Get-Response {
    # Only controls after the most recent user turn belong to this result.
    $buttons=$window.FindAll([TreeScope]::Descendants,[PropertyCondition]::new([AutomationElement]::ControlTypeProperty,[ControlType]::Button))
    $count=0
    $controls=@{}
    foreach ($button in $buttons) {
        $name=$button.Current.Name
        if ($name -eq '复制提示') { $count++; $controls=@{}; continue }
        if ($count -and $name -in @('更多选项','编辑图片','答得好','下载音乐作品','下载')) {
            if ($controls.ContainsKey($name)) { $controls[$name]=$null } else { $controls[$name]=$button }
        }
    }
    return @{count=$count;controls=$controls}
}
function Assert-Parent {
    if (!$inputData.conversation -or (Get-Chat) -cne $inputData.conversation -or
        (Get-Response).count -ne ($inputData.turn-1) -or !(Find-Control $selected Button)) { throw 'conversation_changed' }
    $texts=$window.FindAll([TreeScope]::Descendants,[PropertyCondition]::new([AutomationElement]::ControlTypeProperty,[ControlType]::Text))
    foreach ($text in $texts) {
        if ((Get-Digest $text.Current.Name.Trim()) -ceq $inputData.previous) { return }
    }
    throw 'parent_prompt_missing'
}
function Assert-Request {
    if ((Get-Response).count -ne $inputData.turn -or !(Find-Control $selected Button) -or
        ($inputData.conversation -and (Get-Chat) -cne $inputData.conversation)) { throw 'conversation_changed' }
    $matchesPrompt=$window.FindAll([TreeScope]::Descendants,[PropertyCondition]::new([AutomationElement]::NameProperty,$inputData.prompt.Trim()))
    if (!$matchesPrompt.Count) { throw 'prompt_missing' }
}
function Get-Download {
    $end=[datetime]::UtcNow.AddMinutes(10)
    do {
        Start-Sleep -Seconds 2
        $response=Get-Response
        if ($response.count -lt $inputData.turn) { continue }
        if ($response.count -gt $inputData.turn) { throw 'conversation_changed' }
        $controls=$response.controls
        if ($Action -eq 'image') {
            if ($controls['编辑图片'] -and $controls['更多选项']) {
                Assert-Request
                $more=$controls['更多选项']
                if ($more.GetCurrentPropertyValue([AutomationElement]::IsExpandCollapsePatternAvailableProperty)) { Expand-Control $more } else { Invoke-Control $more }
                return (Wait-Control '下载' MenuItem)
            }
        } else {
            $download=$controls['下载音乐作品']
            if (!$download) { $download=$controls['下载'] }
            if ($download) {
                Assert-Request
                if ($download.GetCurrentPropertyValue([AutomationElement]::IsExpandCollapsePatternAvailableProperty)) { Expand-Control $download } else { Invoke-Control $download }
                Start-Sleep -Milliseconds 900
                $options=@($window.FindAll([TreeScope]::Descendants,[PropertyCondition]::new([AutomationElement]::ControlTypeProperty,[ControlType]::MenuItem)) | Where-Object { $_.Current.Name -match ([regex]::Escape($inputData.format)) })
                if ($options.Count -eq 1) { return $options[0] }
                throw 'format_option_missing'
            }
        }
        if ($controls['答得好'] -and !(Find-Control '停止回答' Button)) {
            if (!$grace) { $grace=[datetime]::UtcNow.AddSeconds(25) }
            if ([datetime]::UtcNow -gt $grace) { throw 'no_media' }
        }
    } while ([datetime]::UtcNow -lt $end)
    throw 'generation_timeout'
}
$apps=@(Get-Process -Name Gemini -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -and $_.MainWindowTitle })
if ($apps.Count -ne 1) { throw 'window_unavailable' }
$app=$apps[0]
$dir=Join-Path $env:LOCALAPPDATA 'Google\Gemini\app-1.29.3'
if ($app.Path -ne (Join-Path $dir 'Gemini.exe') -or (Get-FileHash (Join-Path $dir 'resources\app.asar')).Hash -ne '0D97F88904B821AD0B771E0FD134541170806F697780D503D0C635F7982916A4') { throw 'unsupported_version' }
$window=[AutomationElement]::FromHandle($app.MainWindowHandle)
$pattern=$window.GetCurrentPattern([WindowPattern]::Pattern)
$box=Find-Control '为 Gemini 输入提示' Edit
$draft=(!$box -or (Read-Value $box) -notin @('','描述你的图片','描述要创作的音乐','问问 Gemini') -or (Find-Control '发送' Button))
if ($Action -eq 'status') {
    @{version='1.29.3';window=$pattern.Current.WindowVisualState.ToString();composer=[bool]$box;busy=[bool](Find-Control '停止回答' Button);draft=[bool]$draft;tools=[bool](Find-Control '上传和工具' Button);newChat=[bool](Find-Control '发起新对话' Hyperlink)} | ConvertTo-Json -Compress
    exit
}
$inputData=[Console]::ReadLine() | ConvertFrom-Json
if ($inputData.id -cnotmatch '^[a-z0-9][a-z0-9_-]{7,63}$' -or !$inputData.prompt.Trim()) { throw 'invalid_input' }
if ($Action -eq 'music' -and $inputData.format -notin @('mp3','mp4')) { throw 'invalid_format' }
$file=Join-Path $env:LOCALAPPDATA ("DAB-Gemini-Windows\jobs\"+$inputData.id+"\download.part")
if (!(Test-Path -LiteralPath (Split-Path $file) -PathType Container)) { throw 'missing_job' }
$mutex=[Threading.Mutex]::new($false,'Local\DAB-Gemini-Windows-UI')
try { $locked=$mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked=$true }
if (!$locked) { throw 'desktop_busy' }
try {
    if ($draft -or (Find-Control '停止回答' Button)) { throw 'busy_or_draft' }
    if ($pattern.Current.WindowVisualState -eq 'Minimized') { $pattern.SetWindowVisualState('Normal') }
    $label=if ($Action -eq 'image') { '图片' } else { '音乐' }
    $selected='取消选择“'+$label+'”'
    if ($inputData.turn -gt 1) {
        Assert-Parent
    } else {
        Invoke-Control (Wait-Control '发起新对话' Hyperlink)
        Start-Sleep -Milliseconds 1200
    }
    if (!(Find-Control $selected Button)) {
        Expand-Control (Wait-Control '上传和工具' Button)
        $null=Wait-Control '制作图片' CheckBox
        if ($Action -eq 'music' -and !(Find-Control '制作音乐' CheckBox)) { Expand-Control (Wait-Control '更多工具' MenuItem) }
        (Wait-Control ('制作'+$label) CheckBox).GetCurrentPattern([TogglePattern]::Pattern).Toggle()
    }
    $null=Wait-Control $selected Button
    $box=Wait-Control '为 Gemini 输入提示' Edit
    if ((Get-Response).count -ne ($inputData.turn-1) -or (Find-Control '发送' Button)) { throw 'not_empty' }
    if ((Read-Value $box) -notin @('','描述你的图片','描述要创作的音乐','问问 Gemini')) { throw 'draft_changed' }
    $box.GetCurrentPattern([ValuePattern]::Pattern).SetValue($inputData.prompt)
    $send=Wait-Control '发送' Button
    if ((Read-Value $box) -cne $inputData.prompt.Trim()) { throw 'prompt_mismatch' }
    Write-Stage 'submitting'
    if ([Console]::ReadLine() -ne 'ack') { throw 'no_ack' }
    if ($inputData.turn -gt 1) { Assert-Parent }
    if ((Read-Value $box) -cne $inputData.prompt.Trim() -or !(Find-Control $selected Button)) { throw 'draft_changed' }
    Invoke-Control $send
    $until=[datetime]::UtcNow.AddSeconds(30)
    while ((Get-Response).count -lt $inputData.turn) {
        if ([datetime]::UtcNow -gt $until) { throw 'receipt_timeout' }
        Start-Sleep -Milliseconds 500
    }
    Write-Stage 'submitted'
    $target=Get-Download
    Assert-Request
    Write-Stage ("downloading "+(Get-Chat)).Trim()
    Invoke-Control $target
    Save-Result $file $Action
} finally {
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
