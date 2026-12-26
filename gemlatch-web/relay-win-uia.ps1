# Restricted Windows UIA adapter for Gemini Desktop App (PS 5.1 / 7 compatible).
# Only supports: probe (100% read-only), prepare_empty, deliver_trigger, deliver_continue.
# Never reads Chrome windows, never uses clipboard, never calls BringToFront/SendInput.
# All account names and chat URLs are SHA-256 hashed in-process and never emitted in plain text.
param(
    [Parameter(Mandatory=$true)][ValidateSet('probe','prepare_empty','deliver_trigger','deliver_continue','return_minimized')][string]$Action,
    [string]$RootPath='',
    [string]$WindowId='',
    [int]$ExpectedPid=0,
    [string]$RootChip='',
    [string]$JobId='',
    [string]$ExpectedConversationHash='',
    [string]$ExpectedAccountUiHash='',
    [string]$ExpectedInstance='',
    [string]$InputTick='',
    [string]$OriginalForeground='',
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

$script:DisconnectRegex = '(连接已中断|连接中断|网络已断开|网络连接已断开|生成已中断|回答已中断|出现错误|出了点问题|请求超时|连接失败|无法连接|已停止生成|Something went wrong|Connection lost|Network error|Request timed out|Interrupted|stopped generating|Unable to connect)'

function Emit-Json($obj) {
    if ($script:restoreGuard) { $obj.restoreGuard = $script:restoreGuard }
    if ($script:win -and $script:sys) {
        $target = $script:win.handle
        $fgNow = [RelayUiaNative]::GetForegroundWindow().ToInt64()
        $obj.audit = @{
            minimizedBefore = $script:initialMinimized
            minimizedAfter = [RelayUiaNative]::IsIconic($target)
            foregroundBefore = if ($script:beforeFg) { $script:beforeFg -eq $target.ToInt64() } else { $null }
            foregroundAfter = if ($fgNow) { $fgNow -eq $target.ToInt64() } else { $null }
            restoreRequested = [bool]$script:restoreGuard
        }
    }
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
    $idleMs = if ($okIdle) { ([int64][Environment]::TickCount - $lii.dwTime) -band 4294967295L } else { -1 }
    if ($idleMs -lt 0) { $idleMs = 0 }
    $hDesk = [RelayUiaNative]::OpenInputDesktop(0, $false, 0x0001)
    $unlocked = ($hDesk -ne [IntPtr]::Zero)
    if ($unlocked) { [void][RelayUiaNative]::CloseDesktop($hDesk) }
    $fg = [RelayUiaNative]::GetForegroundWindow().ToInt64()
    return @{ unlocked = $unlocked; idleMs = $idleMs; foregroundHwnd = $fg; inputTick = if ($okIdle) { [string]$lii.dwTime } else { $null } }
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
        try { $txt = ([string]$valPat.Current.Value).Trim() } catch { $hasVal = $false }
    }
    $placeholderRe = '^(描述任务|为 Gemini 输入提示|问问 Gemini|接着提问|Ask Gemini|Enter a prompt for Gemini)$'
    $isEmpty = $hasVal -and ((-not $txt) -or ($txt -match $placeholderRe))
    return @{ editFound = $true; draftText = $txt; draftEmpty = $isEmpty; hasValuePattern = $hasVal }
}

function Get-DocumentConversationHash($rootEl) {
    try {
        $docCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document)
        $doc = $rootEl.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $docCond)
        if ($null -eq $doc) { return @{ hasChatId = $false; conversationHash = '' } }
        $vp = $null
        if (-not $doc.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
            return @{ hasChatId = $false; conversationHash = '' }
        }
        $url = ([string]$vp.Current.Value).Trim()
        if ($url -match '/app/[a-zA-Z0-9_-]{8,}') {
            $cleanUrl = $url.Split('?')[0].Split('#')[0]
            return @{ hasChatId = $true; conversationHash = (Get-Sha256Hex ('agy.relay.conv.v1|' + $cleanUrl)) }
        }
        return @{ hasChatId = $false; conversationHash = '' }
    } catch {
        return @{ hasChatId = $false; conversationHash = '' }
    }
}

function Get-WindowSnapshot($win, $sys, $targetJobId='') {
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
        hasRetryButton = $false
        hasPendingPermission = $false
        mountedFolders = @()
        hasChatId = $false
        conversationHash = ''
        accountUiHash = ''
        hasJobIdInDom = $false
        domTextDigest = ''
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

    # 读取真实会话 URL（在 PS 内部哈希，绝不吐出原始 URL）
    $docInfo = Get-DocumentConversationHash $rootEl
    $snap.hasChatId = $docInfo.hasChatId
    $snap.conversationHash = $docInfo.conversationHash

    # 读取按钮集合（含账号按钮哈希、挂载目录、重试按钮）
    $btnCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
    $allBtns = $rootEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
    $mounted = @()
    foreach ($b in $allBtns) {
        try {
            $nm = ([string]$b.Current.Name).Trim()
            if (-not $nm) { continue }
            # 账号按钮即便 offscreen 仍尝试读哈希，绝不输出明文
            if ((-not $snap.accountUiHash) -and ($nm -match 'Google 账号|Google Account')) {
                $snap.accountUiHash = Get-Sha256Hex ('agy.relay.ui_acct.v1|' + $nm)
            }
            if (-not $b.Current.IsEnabled -or $b.Current.IsOffscreen) { continue }
            if ($nm -match '^(停止回答|停止生成|Stop generating|Stop response)$') { $snap.isGenerating = $true }
            if ($nm -match '^(发送|Send)$') { $snap.hasSendButton = $true }
            if ($nm -match '^任务$|^Tasks?$') { $snap.hasTaskButton = $true }
            if ($nm -match '^文件夹$|^Folders?$') { $snap.hasFolderButton = $true }
            if ($nm -match '^(允许|批准|Allow|Approve)$') { $snap.hasPendingPermission = $true }
            if ($nm -match '^(重试|重新生成|Retry|Regenerate)$') { $snap.hasRetryButton = $true }
            if ($nm -match '^agy-desktop-[a-z0-9_-]{4,}$') { $mounted += $nm }
        } catch {}
    }
    $snap.mountedFolders = @($mounted | Select-Object -Unique)

    $links = @(Find-Controls $rootEl 'Hyperlink' '^(发起新对话|New chat)')
    if ($links.Count -gt 0) { $snap.hasNewChatButton = $true }
    if (-not $snap.hasNewChatButton) {
        $ncBtns = @(Find-Controls $rootEl 'Button' '^(发起新对话|New chat)')
        if ($ncBtns.Count -gt 0) { $snap.hasNewChatButton = $true }
    }

    $snap.conversationHint = if ($snap.conversationHash) { $snap.conversationHash } else { Get-Sha256Hex ("win:" + $win.windowId + "|title:" + $win.title) }

    # 扫描文本节点：核对 job_id 是否在本对话 DOM 中、计算无变化摘要、识别断联/错误文案
    try {
        $txtCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)
        $txts = $rootEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $txtCond)
        $jobNeedle = if ($targetJobId) { 'relay-' + $targetJobId } else { '' }
        $visParts = New-Object System.Collections.Generic.List[string]
        $foundErr = ''
        for ($i = 0; $i -lt $txts.Count; $i++) {
            try {
                $t = ([string]$txts[$i].Current.Name).Trim()
                if (-not $t) { continue }
                if ($jobNeedle -and (-not $snap.hasJobIdInDom) -and ($t.IndexOf($jobNeedle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)) {
                    $snap.hasJobIdInDom = $true
                }
                if (-not $txts[$i].Current.IsOffscreen) {
                    $visParts.Add($t.Length.ToString() + ':' + (Get-Sha256Hex $t).Substring(0, 8))
                }
                if ($t -match $script:DisconnectRegex) {
                    $foundErr = if ($t.Length -gt 160) { $t.Substring(0, 160) } else { $t }
                }
            } catch {}
        }
        $snap.domTextDigest = Get-Sha256Hex (($visParts -join '|') + '|gen=' + $snap.isGenerating + '|retry=' + $snap.hasRetryButton)
        if ($foundErr) {
            $snap.lastAssistantText = $foundErr
        } elseif ($snap.hasRetryButton -and (-not $snap.isGenerating)) {
            $snap.lastAssistantText = 'retry_button_visible'
        }
    } catch {}
    return $snap
}

function Invoke-UiaElement($el) {
    if ([RelayUiaNative]::IsIconic($script:win.handle)) {
        Emit-Json @{ ok=$false; reason='window_minimized' }
        exit 0
    }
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
    $targetWin = $wins[0]
    # A probe may observe a minimized window, never change its state.
    $pSnap = Get-WindowSnapshot $targetWin $sys $JobId
    if ($targetWin.minimized) { $pSnap.reason = 'window_minimized'; $pSnap.isGenerating = $null }
    Emit-Json $pSnap
    exit 0
}

if ($wins.Count -ne 1) {
    Emit-Json @{ ok = $false; reason = 'gemini_window_count'; windowCount = $wins.Count; focusTouched = $false }
    exit 0
}
$win = $wins[0]
$initialMinimized = $win.minimized
$beforeFg = $sys.foregroundHwnd
$focusTouched = $false

if ($ExpectedInstance -and ($ExpectedInstance -ne $win.appInstance -or $WindowId -ne [string]$win.windowId)) {
    Emit-Json @{ ok=$false; reason='window_drift' }
    exit 0
}
if ($Action -eq 'return_minimized') {
    $now = Get-SystemFacts
    if (-not $ExpectedInstance -or -not $InputTick -or -not $OriginalForeground -or
        $ExpectedPid -ne $win.pid -or -not $now.unlocked -or -not $now.foregroundHwnd -or
        $now.inputTick -ne $InputTick -or [string]$now.foregroundHwnd -ne $OriginalForeground -or
        $now.foregroundHwnd -eq $win.windowId -or [RelayUiaNative]::IsIconic($win.handle)) {
        Emit-Json @{ ok=$false; reason='return_skipped' }
        exit 0
    }
    [void][RelayUiaNative]::ShowWindow($win.handle, 7) # SW_SHOWMINNOACTIVE
    Start-Sleep -Milliseconds 150
    Emit-Json @{ ok=[RelayUiaNative]::IsIconic($win.handle); reason='return_checked' }
    exit 0
}

if ($Action -eq 'prepare_empty') {
    if (-not $sys.unlocked) {
        Emit-Json @{ ok = $false; reason = 'screen_locked'; focusTouched = $false }
        exit 0
    }
    if (-not $WindowId -or $WindowId -ne [string]$win.windowId -or $ExpectedPid -ne $win.pid) {
        Emit-Json @{ ok=$false; reason='window_drift' }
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
        $check = Get-SystemFacts
        if ($win.appInstance -match ':0$' -or -not $check.inputTick -or -not $check.unlocked -or
            -not $check.foregroundHwnd -or $check.foregroundHwnd -eq $win.windowId -or
            $check.inputTick -ne $sys.inputTick -or -not [RelayUiaNative]::IsIconic($win.handle)) {
            Emit-Json @{ ok=$false; reason='window_changed' }
            exit 0
        }
        $script:restoreGuard = @{ pid=$win.pid; window=[string]$win.windowId; instance=$win.appInstance
            inputTick=$check.inputTick; foreground=[string]$check.foregroundHwnd }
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
    if (-not $preSnap.editFound -or -not $preSnap.draftEmpty) {
        Emit-Json @{ ok = $false; reason = 'draft_not_empty'; focusTouched = $focusTouched }
        exit 0
    }

    $newChat = Wait-Control $rootEl 'Hyperlink' '^(发起新对话|New chat)' 8 150
    if ($null -eq $newChat) {
        $newChat = Wait-Control $rootEl 'Button' '^(发起新对话|New chat)' 4 150
    }
    if ($null -eq $newChat -and $preSnap.hasChatId) {
        Emit-Json @{ ok=$false; reason='new_chat_unavailable' }
        exit 0
    }
    if ($null -ne $newChat) {
        if (-not (Invoke-UiaElement $newChat)) {
            Emit-Json @{ ok=$false; reason='new_chat_failed' }
            exit 0
        }
        Start-Sleep -Milliseconds 700
    }

    $folderBtn = Wait-Control $rootEl 'Button' '^文件夹$|^Folders?$' 5 150
    if ($null -eq $folderBtn) {
        $taskBtn = Wait-Control $rootEl 'Button' '^任务$|^Tasks?$' 12 150
        if ($null -ne $taskBtn) {
            [void](Invoke-UiaElement $taskBtn)
            Start-Sleep -Milliseconds 450
        }
        $folderBtn = Wait-Control $rootEl 'Button' '^文件夹$|^Folders?$' 12 150
    }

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
    if ($preSnap.hasChatId -and $postSnap.conversationHash -eq $preSnap.conversationHash) {
        Emit-Json @{ ok=$false; reason='conversation_unchanged' }
        exit 0
    }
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
        accountUiHash = $postSnap.accountUiHash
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
    if ($ExpectedConversationHash -and $preSnap.conversationHint -ne $ExpectedConversationHash) {
        Emit-Json @{ ok=$false; reason='conversation_drift'; confirmedNewTurn=$false }
        exit 0
    }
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
    if ([RelayUiaNative]::IsIconic($win.handle)) {
        Emit-Json @{ ok=$false; reason='window_minimized'; confirmedNewTurn=$false }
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
    if ([RelayUiaNative]::IsIconic($win.handle)) {
        Emit-Json @{ ok=$false; reason='window_minimized'; confirmedNewTurn=$false }
        exit 0
    }
    if (([string]$valPat.Current.Value).Trim() -ne $trigger) {
        Emit-Json @{ ok=$false; reason='draft_changed'; confirmedNewTurn=$false }
        exit 0
    }
    $inv.Invoke()

    # 轮询最多 5 秒确认新回合启动
    $confirmed = $false
    for ($i = 0; $i -lt 12; $i++) {
        Start-Sleep -Milliseconds 400
        $after = Get-WindowSnapshot $win (Get-SystemFacts)
        if ($after.isGenerating -or ($after.draftEmpty -and -not $after.hasSendButton)) {
            $confirmed = $true
            break
        }
    }
    # 确认发单后，额外轮询最多 4 秒等待会话 URL 落定 /app/<chat_id> 并捕获脱敏 sessionMeta
    $convHash = ''
    $acctHash = $preSnap.accountUiHash
    if ($confirmed) {
        for ($j = 0; $j -lt 10; $j++) {
            $docInfo = Get-DocumentConversationHash $rootEl
            if ($docInfo.hasChatId -and $docInfo.conversationHash) {
                $convHash = $docInfo.conversationHash
                break
            }
            Start-Sleep -Milliseconds 400
        }
        if (-not $acctHash) {
            $acctSnap = Get-WindowSnapshot $win (Get-SystemFacts)
            $acctHash = $acctSnap.accountUiHash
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
        sessionMeta = @{
            windowId = [string]$win.windowId
            pid = $win.pid
            appInstance = $win.appInstance
            conversationHash = $convHash
            accountUiHash = $acctHash
            rootChip = $RootChip
        }
    }
    exit 0
}

if ($Action -eq 'deliver_continue') {
    # 硬编码唯一允许文本，严禁从任何参数或环境变量读取
    $literal = '继续'
    if (-not $sys.unlocked) {
        Emit-Json @{ ok = $false; reason = 'screen_locked'; confirmedNewTurn = $false; focusTouched = $false }
        exit 0
    }
    if ($win.minimized) {
        Emit-Json @{ ok=$false; reason='window_minimized'; confirmedNewTurn=$false }
        exit 0
    }
    if ($WindowId -and ([string]$win.windowId -ne $WindowId)) {
        Emit-Json @{ ok = $false; reason = 'window_drift'; confirmedNewTurn = $false; focusTouched = $focusTouched }
        exit 0
    }
    if ($ExpectedPid -gt 0 -and $win.pid -ne $ExpectedPid) {
        Emit-Json @{ ok = $false; reason = 'pid_drift'; confirmedNewTurn = $false; focusTouched = $focusTouched }
        exit 0
    }
    $rootEl = [System.Windows.Automation.AutomationElement]::FromHandle($win.handle)
    $preSnap = Get-WindowSnapshot $win $sys $JobId
    if ($ExpectedConversationHash) {
        if ($preSnap.conversationHash -ne $ExpectedConversationHash) {
            Emit-Json @{ ok = $false; reason = 'conversation_drift'; confirmedNewTurn = $false; focusTouched = $focusTouched }
            exit 0
        }
    } elseif ($JobId) {
        if (-not $preSnap.hasJobIdInDom) {
            Emit-Json @{ ok = $false; reason = 'job_id_not_in_conversation'; confirmedNewTurn = $false; focusTouched = $focusTouched }
            exit 0
        }
    } else {
        Emit-Json @{ ok = $false; reason = 'missing_conversation_binding'; confirmedNewTurn = $false; focusTouched = $focusTouched }
        exit 0
    }
    if ($ExpectedAccountUiHash -and $preSnap.accountUiHash -and ($preSnap.accountUiHash -ne $ExpectedAccountUiHash)) {
        Emit-Json @{ ok = $false; reason = 'account_drift'; confirmedNewTurn = $false; focusTouched = $focusTouched }
        exit 0
    }
    if ($RootChip -and ($preSnap.mountedFolders -notcontains $RootChip)) {
        Emit-Json @{ ok = $false; reason = 'root_chip_missing'; confirmedNewTurn = $false; focusTouched = $focusTouched }
        exit 0
    }
    if ($preSnap.isGenerating -or $preSnap.hasPendingPermission -or (-not $preSnap.draftEmpty)) {
        Emit-Json @{ ok = $false; reason = 'state_changed_before_continue'; confirmedNewTurn = $false; focusTouched = $false }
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
    if ([RelayUiaNative]::IsIconic($win.handle)) {
        Emit-Json @{ ok=$false; reason='window_minimized'; confirmedNewTurn=$false }
        exit 0
    }
    $valPat.SetValue($literal)
    Start-Sleep -Milliseconds 250
    $echo = ([string]$valPat.Current.Value).Trim()
    if ($echo -ne $literal) {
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
    if ([RelayUiaNative]::IsIconic($win.handle)) {
        Emit-Json @{ ok=$false; reason='window_minimized'; confirmedNewTurn=$false }
        exit 0
    }
    if (([string]$valPat.Current.Value).Trim() -ne $literal) {
        Emit-Json @{ ok=$false; reason='draft_changed'; confirmedNewTurn=$false }
        exit 0
    }
    $inv.Invoke()

    $confirmed = $false
    for ($i = 0; $i -lt 12; $i++) {
        Start-Sleep -Milliseconds 400
        $after = Get-WindowSnapshot $win (Get-SystemFacts) $JobId
        if ($after.isGenerating -or ($after.draftEmpty -and -not $after.hasSendButton)) {
            $confirmed = $true
            break
        }
    }
    $afterFg = [RelayUiaNative]::GetForegroundWindow().ToInt64()
    if ($afterFg -ne $beforeFg) { $focusTouched = $true }
    Emit-Json @{
        ok = $confirmed
        reason = if ($confirmed) { 'continue_confirmed' } else { 'continue_unconfirmed' }
        confirmedNewTurn = $confirmed
        focusTouched = $focusTouched
        beforeForeground = $beforeFg
        afterForeground = $afterFg
    }
    exit 0
}
