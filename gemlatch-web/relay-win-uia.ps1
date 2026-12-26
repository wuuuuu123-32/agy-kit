# Restricted Windows UIA adapter for Gemini Desktop App (PS 5.1 / 7 compatible).
# Only supports: probe (100% read-only), prepare_empty, deliver_trigger.
# Never reads Chrome windows, never uses clipboard, never calls BringToFront/SendInput.
param(
    [Parameter(Mandatory=$true)][ValidateSet('probe','prepare_empty','deliver_trigger')][string]$Action,
    [string]$RootPath='',
    [string]$WindowId='',
    [int]$ExpectedPid=0,
    [string]$RootChip='',
    [switch]$AllowRestore
)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName UIAutomationClient | Out-Null
Add-Type -AssemblyName UIAutomationTypes | Out-Null

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class RelayUiaNative {
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool CloseDesktop(IntPtr hDesktop);
}
'@ | Out-Null

function Emit-Json($obj) {
    $json = $obj | ConvertTo-Json -Depth 10 -Compress
    [Console]::Out.WriteLine($json)
}

function Get-Sha256Hex([string]$text) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($text)
        return ([System.BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant()
    } finally { $sha.Dispose() }
}

function Get-SystemFacts {
    $lii = New-Object RelayUiaNative+LASTINPUTINFO
    $lii.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf($lii)
    $okIdle = [RelayUiaNative]::GetLastInputInfo([ref]$lii)
    $idleMs = if ($okIdle) { [int64](([uint32][Environment]::TickCount) - $lii.dwTime) } else { -1 }
    if ($idleMs -lt 0) { $idleMs = 0 }
    $hDesk = [RelayUiaNative]::OpenInputDesktop(0, $false, 0x0001)
    $unlocked = ($hDesk -ne [IntPtr]::Zero)
    if ($unlocked) { [void][RelayUiaNative]::CloseDesktop($hDesk) }
    $fg = [RelayUiaNative]::GetForegroundWindow().ToInt64()
    return @{ unlocked = $unlocked; idleMs = $idleMs; foregroundHwnd = $fg }
}

function Get-GeminiWindows {
    $curSession = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    $list = @()
    $procs = @(Get-Process -Name 'Gemini' -ErrorAction SilentlyContinue)
    foreach ($p in $procs) {
        if ($p.SessionId -ne $curSession) { continue }
        $exePath = ''
        try { $exePath = [string]$p.MainModule.FileName } catch {}
        if ($exePath -notmatch '\\Google\\Gemini\\.*\\Gemini\.exe$') { continue }
        $hw = $p.MainWindowHandle
        if ($hw -eq [IntPtr]::Zero) { continue }
        if (-not [RelayUiaNative]::IsWindowVisible($hw)) { continue }
        $sb = New-Object System.Text.StringBuilder 512
        [void][RelayUiaNative]::GetWindowText($hw, $sb, $sb.Capacity)
        $bornTicks = 0
        try { $bornTicks = $p.StartTime.ToUniversalTime().Ticks } catch {}
        $list += @{
            windowId = $hw.ToInt64()
            handle = $hw
            pid = [int]$p.Id
            appInstance = "$($p.Id):$bornTicks"
            title = $sb.ToString()
            minimized = [RelayUiaNative]::IsIconic($hw)
        }
    }
    return $list
}

function Find-Controls($rootEl, $controlTypeName, $nameRegex) {
    $type = [System.Windows.Automation.ControlType]::$controlTypeName
    $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, $type)
    $all = $rootEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
    $hits = @()
    foreach ($el in $all) {
        try {
            if (-not $el.Current.IsEnabled) { continue }
            if ($el.Current.IsOffscreen) { continue }
            $nm = [string]$el.Current.Name
            if ($nameRegex -and ($nm -notmatch $nameRegex)) { continue }
            $hits += $el
        } catch {}
    }
    return $hits
}

function Get-EditElement($rootEl) {
    $hits = @(Find-Controls $rootEl 'Edit' '^(为 Gemini 输入提示|描述任务|问问 Gemini|接着提问|Ask Gemini|Enter a prompt for Gemini)$')
    if ($hits.Count -ge 1) { return $hits[0] }
    $fallback = @(Find-Controls $rootEl 'Edit' '')
    if ($fallback.Count -eq 1) { return $fallback[0] }
    return $null
}

function Get-EditTextInfo($editEl) {
    if ($null -eq $editEl) {
        return @{ editFound = $false; draftText = ''; draftEmpty = $false; hasValuePattern = $false }
    }
    $valPat = $null
    $hasVal = $editEl.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$valPat)
    $txt = ''
    if ($hasVal) {
        try { $txt = ([string]$valPat.Current.Value).Trim() } catch {}
    }
    $placeholderRe = '^(描述任务|为 Gemini 输入提示|问问 Gemini|接着提问|Ask Gemini|Enter a prompt for Gemini)$'
    $isEmpty = $hasVal -and ((-not $txt) -or ($txt -match $placeholderRe))
    return @{ editFound = $true; draftText = $txt; draftEmpty = $isEmpty; hasValuePattern = $hasVal }
}

function Get-WindowSnapshot($win, $sys) {
    $snap = @{
        ok = $true
        windowCount = 1
        windowId = [string]$win.windowId
        pid = $win.pid
        appInstance = $win.appInstance
        title = $win.title
        minimized = $win.minimized
        unlocked = $sys.unlocked
        idleMs = $sys.idleMs
        foregroundHwnd = $sys.foregroundHwnd
        editFound = $false
        hasValuePattern = $false
        draftEmpty = $false
        isGenerating = $false
        hasSendButton = $false
        hasNewChatButton = $false
        hasTaskButton = $false
        hasFolderButton = $false
        hasPendingPermission = $false
        mountedFolders = @()
        conversationHint = ''
        lastAssistantText = ''
    }
    if ($win.minimized) { return $snap }
    $rootEl = [System.Windows.Automation.AutomationElement]::FromHandle($win.handle)
    $editEl = Get-EditElement $rootEl
    $editInfo = Get-EditTextInfo $editEl
    $snap.editFound = $editInfo.editFound
    $snap.hasValuePattern = $editInfo.hasValuePattern
    $snap.draftEmpty = $editInfo.draftEmpty
    $snap.draftLength = $editInfo.draftText.Length

    $btns = @(Find-Controls $rootEl 'Button' '')
    $mounted = @()
    foreach ($b in $btns) {
        $nm = ''
        try { $nm = [string]$b.Current.Name } catch {}
        if ($nm -match '^(停止回答|停止生成|Stop generating|Stop response)$') { $snap.isGenerating = $true }
        if ($nm -match '^(发送|Send)$') { $snap.hasSendButton = $true }
        if ($nm -match '^任务$|^Tasks?$') { $snap.hasTaskButton = $true }
        if ($nm -match '^文件夹$|^Folders?$') { $snap.hasFolderButton = $true }
        if ($nm -match '^(允许|批准|Allow|Approve)$') { $snap.hasPendingPermission = $true }
        if ($nm -match '^agy-desktop-[a-z0-9_-]{4,}$') { $mounted += $nm }
    }
    $snap.mountedFolders = @($mounted | Select-Object -Unique)

    $links = @(Find-Controls $rootEl 'Hyperlink' '^(发起新对话|New chat)')
    if ($links.Count -gt 0) { $snap.hasNewChatButton = $true }
    if (-not $snap.hasNewChatButton) {
        $ncBtns = @(Find-Controls $rootEl 'Button' '^(发起新对话|New chat)')
        if ($ncBtns.Count -gt 0) { $snap.hasNewChatButton = $true }
    }

    # 读取会话标题哈希与末条错误提示（不吐出正常长对话正文）
    $snap.conversationHint = Get-Sha256Hex ("win:" + $win.windowId + "|title:" + $win.title)
    try {
        $txtCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)
        $txts = $rootEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $txtCond)
        $errRe = '(连接已中断|网络已断开|生成已中断|请求超时|连接失败|Something went wrong|Connection lost|Network error|Request timed out|Interrupted)'
        for ($i = $txts.Count - 1; $i -ge 0; $i--) {
            $t = ''
            try { $t = ([string]$txts[$i].Current.Name).Trim() } catch {}
            if ($t -and $t -match $errRe) {
                if ($t.Length -gt 160) { $t = $t.Substring(0, 160) }
                $snap.lastAssistantText = $t
                break
            }
        }
    } catch {}
    return $snap
}

function Invoke-UiaElement($el) {
    $inv = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$inv)) {
        $inv.Invoke()
        return $true
    }
    $tog = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tog)) {
        if ($tog.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::Off) { $tog.Toggle() }
        return $true
    }
    $exp = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$exp)) {
        $exp.Expand()
        return $true
    }
    return $false
}

function Wait-Control($rootEl, $controlTypeName, $nameRegex, $tries=20, $gapMs=150) {
    for ($i = 0; $i -lt $tries; $i++) {
        $hits = @(Find-Controls $rootEl $controlTypeName $nameRegex)
        if ($hits.Count -ge 1) { return $hits[0] }
        Start-Sleep -Milliseconds $gapMs
    }
    return $null
}

$sys = Get-SystemFacts
$wins = @(Get-GeminiWindows)

if ($Action -eq 'probe') {
    if ($wins.Count -ne 1) {
        Emit-Json @{
            ok = $false
            reason = 'gemini_window_count'
            windowCount = $wins.Count
            unlocked = $sys.unlocked
            idleMs = $sys.idleMs
            foregroundHwnd = $sys.foregroundHwnd
        }
        exit 0
    }
    Emit-Json (Get-WindowSnapshot $wins[0] $sys)
    exit 0
}

if ($wins.Count -ne 1) {
    Emit-Json @{ ok = $false; reason = 'gemini_window_count'; windowCount = $wins.Count; focusTouched = $false }
    exit 0
}
$win = $wins[0]
$beforeFg = $sys.foregroundHwnd
$focusTouched = $false

if ($Action -eq 'prepare_empty') {
    if (-not $sys.unlocked) {
        Emit-Json @{ ok = $false; reason = 'screen_locked'; focusTouched = $false }
        exit 0
    }
    if (-not $RootPath) {
        Emit-Json @{ ok = $false; reason = 'missing_root_path'; focusTouched = $false }
        exit 0
    }
    $chipName = Split-Path -Leaf $RootPath.TrimEnd('\','/')
    if ($win.minimized) {
        if (-not $AllowRestore) {
            Emit-Json @{ ok = $false; reason = 'window_minimized'; focusTouched = $false }
            exit 0
        }
        [void][RelayUiaNative]::ShowWindow($win.handle, 4)  # SW_SHOWNOACTIVATE
        Start-Sleep -Milliseconds 350
        $afterRestoreFg = [RelayUiaNative]::GetForegroundWindow().ToInt64()
        if ($afterRestoreFg -ne $beforeFg) { $focusTouched = $true }
        $win.minimized = [RelayUiaNative]::IsIconic($win.handle)
        if ($win.minimized) {
            Emit-Json @{ ok = $false; reason = 'restore_failed'; focusTouched = $focusTouched }
            exit 0
        }
    }
    $rootEl = [System.Windows.Automation.AutomationElement]::FromHandle($win.handle)
    $preSnap = Get-WindowSnapshot $win (Get-SystemFacts)
    if ($preSnap.hasPendingPermission) {
        Emit-Json @{ ok = $false; reason = 'pending_permission'; focusTouched = $focusTouched }
        exit 0
    }
    if ($preSnap.isGenerating) {
        Emit-Json @{ ok = $false; reason = 'window_busy_generating'; focusTouched = $focusTouched }
        exit 0
    }
    if ($preSnap.editFound -and -not $preSnap.draftEmpty) {
        Emit-Json @{ ok = $false; reason = 'draft_not_empty'; focusTouched = $focusTouched }
        exit 0
    }

    # 点击发起新对话，确保处于全新空会话
    $newChat = Wait-Control $rootEl 'Hyperlink' '^(发起新对话|New chat)' 8 150
    if ($null -eq $newChat) {
        $newChat = Wait-Control $rootEl 'Button' '^(发起新对话|New chat)' 4 150
    }
    if ($null -ne $newChat) {
        [void](Invoke-UiaElement $newChat)
        Start-Sleep -Milliseconds 700
    }

    # 确保处于任务模式并看到文件夹按钮
    $folderBtn = Wait-Control $rootEl 'Button' '^文件夹$|^Folders?$' 5 150
    if ($null -eq $folderBtn) {
        $taskBtn = Wait-Control $rootEl 'Button' '^任务$|^Tasks?$' 12 150
        if ($null -ne $taskBtn) {
            [void](Invoke-UiaElement $taskBtn)
            Start-Sleep -Milliseconds 450
        }
        $folderBtn = Wait-Control $rootEl 'Button' '^文件夹$|^Folders?$' 12 150
    }

    # 若目标根目录尚未挂载，展开文件夹列表选择
    $chipBtn = Wait-Control $rootEl 'Button' ('^' + [regex]::Escape($chipName) + '$') 4 150
    if ($null -eq $chipBtn -and $null -ne $folderBtn) {
        [void](Invoke-UiaElement $folderBtn)
        Start-Sleep -Milliseconds 350
        $matchPath = '(^|\s)' + [regex]::Escape($RootPath.TrimEnd('\','/')) + '[\\/]?($|\s)'
        $item = Wait-Control $rootEl 'ListItem' $matchPath 12 150
        if ($null -eq $item) {
            $item = Wait-Control $rootEl 'MenuItem' $matchPath 4 150
        }
        if ($null -ne $item) {
            [void](Invoke-UiaElement $item)
            Start-Sleep -Milliseconds 400
        }
        $chipBtn = Wait-Control $rootEl 'Button' ('^' + [regex]::Escape($chipName) + '$') 10 150
    }

    $postSys = Get-SystemFacts
    if ($postSys.foregroundHwnd -ne $beforeFg) { $focusTouched = $true }
    $postSnap = Get-WindowSnapshot $win $postSys
    $chipMounted = ($postSnap.mountedFolders -contains $chipName)
    $okReady = $postSnap.unlocked -and $postSnap.editFound -and $postSnap.hasValuePattern -and $postSnap.draftEmpty -and (-not $postSnap.isGenerating) -and (-not $postSnap.hasPendingPermission) -and $chipMounted
    $reason = if ($okReady) { 'ready' }
        elseif (-not $chipMounted) { 'root_folder_not_mounted' }
        elseif (-not $postSnap.editFound) { 'edit_not_found' }
        elseif (-not $postSnap.hasValuePattern) { 'no_value_pattern' }
        elseif (-not $postSnap.draftEmpty) { 'draft_not_empty' }
        elseif ($postSnap.isGenerating) { 'window_busy_generating' }
        else { 'window_not_ready' }

    Emit-Json @{
        ok = $okReady
        reason = $reason
        window = $postSnap.windowId
        pid = $postSnap.pid
        appInstance = $postSnap.appInstance
        conversation = $postSnap.conversationHint
        root = $RootPath
        rootChip = $chipName
        rootChipMounted = $chipMounted
        mountedFolders = $postSnap.mountedFolders
        empty = $postSnap.draftEmpty
        draftEmpty = $postSnap.draftEmpty
        hasValuePattern = $postSnap.hasValuePattern
        notGenerating = (-not $postSnap.isGenerating)
        noPendingPermission = (-not $postSnap.hasPendingPermission)
        unlocked = $postSnap.unlocked
        idleMs = $postSnap.idleMs
        focusTouched = $focusTouched
        beforeForeground = $beforeFg
        afterForeground = $postSys.foregroundHwnd
    }
    exit 0
}

if ($Action -eq 'deliver_trigger') {
    $b64 = [string]$env:AGY_RELAY_TRIGGER_B64
    if (-not $b64) {
        Emit-Json @{ ok = $false; reason = 'missing_trigger'; confirmedNewTurn = $false; focusTouched = $false }
        exit 0
    }
    $trigger = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64)).Trim()
    if ($trigger -notmatch 'relay-dr_\d{8}_\d{6}_[a-f0-9]{6}/brief(?:-resume-a\d+)?\.txt') {
        Emit-Json @{ ok = $false; reason = 'invalid_trigger_format'; confirmedNewTurn = $false; focusTouched = $false }
        exit 0
    }
    if ($WindowId -and ([string]$win.windowId -ne $WindowId)) {
        Emit-Json @{ ok = $false; reason = 'window_drift'; confirmedNewTurn = $false; focusTouched = $false }
        exit 0
    }
    if ($ExpectedPid -gt 0 -and $win.pid -ne $ExpectedPid) {
        Emit-Json @{ ok = $false; reason = 'pid_drift'; confirmedNewTurn = $false; focusTouched = $false }
        exit 0
    }
    if ($win.minimized -or (-not $sys.unlocked)) {
        Emit-Json @{ ok = $false; reason = 'window_unavailable'; confirmedNewTurn = $false; focusTouched = $false }
        exit 0
    }
    $rootEl = [System.Windows.Automation.AutomationElement]::FromHandle($win.handle)
    $preSnap = Get-WindowSnapshot $win $sys
    if ($preSnap.isGenerating -or $preSnap.hasPendingPermission -or (-not $preSnap.draftEmpty)) {
        Emit-Json @{ ok = $false; reason = 'state_changed_before_send'; confirmedNewTurn = $false; focusTouched = $false }
        exit 0
    }
    if ($RootChip -and ($preSnap.mountedFolders -notcontains $RootChip)) {
        Emit-Json @{ ok = $false; reason = 'root_chip_missing'; confirmedNewTurn = $false; focusTouched = $false }
        exit 0
    }
    $editEl = Get-EditElement $rootEl
    if ($null -eq $editEl) {
        Emit-Json @{ ok = $false; reason = 'edit_not_found'; confirmedNewTurn = $false; focusTouched = $false }
        exit 0
    }
    $valPat = $null
    if (-not $editEl.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$valPat)) {
        Emit-Json @{ ok = $false; reason = 'no_value_pattern'; confirmedNewTurn = $false; focusTouched = $false }
        exit 0
    }
    $valPat.SetValue($trigger)
    Start-Sleep -Milliseconds 250
    $echo = ([string]$valPat.Current.Value).Trim()
    if ($echo -ne $trigger) {
        Emit-Json @{ ok = $false; reason = 'set_value_mismatch'; confirmedNewTurn = $false; focusTouched = $false }
        exit 0
    }
    $sendBtn = Wait-Control $rootEl 'Button' '^(发送|Send)$' 10 150
    if ($null -eq $sendBtn) {
        Emit-Json @{ ok = $false; reason = 'send_button_missing'; confirmedNewTurn = $false; focusTouched = $false }
        exit 0
    }
    $inv = $null
    if (-not $sendBtn.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$inv)) {
        Emit-Json @{ ok = $false; reason = 'send_no_invoke'; confirmedNewTurn = $false; focusTouched = $false }
        exit 0
    }
    $inv.Invoke()

    # 轮询最多 5 秒确认新回合已启动（停止按钮出现 或 输入框清空且发送按钮消失）
    $confirmed = $false
    for ($i = 0; $i -lt 12; $i++) {
        Start-Sleep -Milliseconds 400
        $after = Get-WindowSnapshot $win (Get-SystemFacts)
        if ($after.isGenerating -or ($after.draftEmpty -and -not $after.hasSendButton)) {
            $confirmed = $true
            break
        }
    }
    $afterFg = [RelayUiaNative]::GetForegroundWindow().ToInt64()
    if ($afterFg -ne $beforeFg) { $focusTouched = $true }
    Emit-Json @{
        ok = $confirmed
        reason = if ($confirmed) { 'sent_confirmed' } else { 'send_unconfirmed' }
        confirmedNewTurn = $confirmed
        focusTouched = $focusTouched
        beforeForeground = $beforeFg
        afterForeground = $afterFg
    }
    exit 0
}
