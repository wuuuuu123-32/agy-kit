param(
    [string]$Path,
    [switch]$Json,
    [string[]]$RequiredSection = @(),
    [string[]]$RequiredSheet = @()
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Emit-Failure([string]$Fmt, [string]$ErrCode) {
    if ($Json) {
        $obj = [ordered]@{
            ok                = $false
            format            = $Fmt
            entries_count     = 0
            chars             = 0
            paragraphs        = 0
            tables            = 0
            sheets            = @()
            rows              = 0
            has_macros        = $false
            has_external_rels = $false
            missing_sections  = @()
            missing_sheets    = @()
            error             = $ErrCode
        }
        Write-Output ($obj | ConvertTo-Json -Depth 5 -Compress)
    }
    exit 1
}

function Read-ZipTextSafe($Entry, [int]$MaxBytes = 16777216) {
    if ($null -eq $Entry -or $Entry.Length -gt $MaxBytes) {
        throw 'entry_too_large'
    }
    $sr = New-Object IO.StreamReader($Entry.Open(), [System.Text.Encoding]::UTF8)
    try { return $sr.ReadToEnd() } finally { $sr.Dispose() }
}

function Parse-XmlSafe([string]$Raw) {
    $settings = New-Object Xml.XmlReaderSettings
    $settings.DtdProcessing = 'Prohibit'
    $settings.XmlResolver = $null
    $settings.MaxCharactersInDocument = 16777216
    $strReader = New-Object IO.StringReader($Raw)
    $xmlReader = [Xml.XmlReader]::Create($strReader, $settings)
    try {
        $doc = New-Object Xml.XmlDocument
        $doc.XmlResolver = $null
        $doc.Load($xmlReader)
        return $doc
    } finally {
        $xmlReader.Dispose()
        $strReader.Dispose()
    }
}

$fmt = ''
if ($Path -and $Path.ToLowerInvariant().EndsWith('.docx')) { $fmt = 'docx' }
elseif ($Path -and $Path.ToLowerInvariant().EndsWith('.xlsx')) { $fmt = 'xlsx' }
else { Emit-Failure '' 'unsupported_format' }

if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    Emit-Failure $fmt 'file_not_found'
}

$zip = $null
try {
    $zip = [IO.Compression.ZipFile]::OpenRead($Path)
    $entries = @($zip.Entries)
    $entriesCount = $entries.Count
    $parts = @('[Content_Types].xml', '_rels/.rels')
    if ($fmt -eq 'docx') { $parts += 'word/document.xml' }
    else { $parts += @('xl/workbook.xml', 'xl/worksheets/sheet1.xml') }

    $hasMacros = $false
    $hasExternalRels = $false
    foreach ($en in $entries) {
        if ($en.FullName -match 'vbaProject\.bin$|\.(bin|exe|bat|cmd|ps1)$') {
            $hasMacros = $true
        }
        if ($en.FullName -match '\.rels$' -and $en.Length -le 2097152) {
            $relTxt = Read-ZipTextSafe $en 2097152
            if ($relTxt -match 'TargetMode\s*=\s*"External"') {
                $hasExternalRels = $true
            }
        }
    }

    $expectedRoots = @{
        '[Content_Types].xml'       = 'Types'
        '_rels/.rels'               = 'Relationships'
        'word/document.xml'         = 'document'
        'xl/workbook.xml'           = 'workbook'
        'xl/worksheets/sheet1.xml'  = 'worksheet'
    }

    $parsedDocs = @{}
    foreach ($part in $parts) {
        $item = $zip.GetEntry($part)
        if ($null -eq $item -or $item.Length -gt 16777216) {
            Emit-Failure $fmt 'missing_required_part'
        }
        $raw = Read-ZipTextSafe $item 16777216
        $doc = Parse-XmlSafe $raw
        if ($null -eq $doc.DocumentElement -or $doc.DocumentElement.LocalName -ne $expectedRoots[$part]) {
            Emit-Failure $fmt 'invalid_xml_root'
        }
        $parsedDocs[$part] = $doc
    }

    if (-not $Json) {
        if ($hasMacros) { exit 1 }
        'VALID'
        exit 0
    }

    $chars = 0
    $paragraphs = 0
    $tables = 0
    $sheets = New-Object System.Collections.Generic.List[string]
    $rows = 0
    $missingSections = New-Object System.Collections.Generic.List[string]
    $missingSheets = New-Object System.Collections.Generic.List[string]
    $fullText = ''

    if ($fmt -eq 'docx') {
        $doc = $parsedDocs['word/document.xml']
        $ns = New-Object Xml.XmlNamespaceManager($doc.NameTable)
        $ns.AddNamespace('w', 'http://schemas.openxmlformats.org/wordprocessingml/2006/main')
        $pNodes = @($doc.SelectNodes('//w:p', $ns))
        $texts = New-Object System.Collections.Generic.List[string]
        foreach ($pn in $pNodes) {
            $t = [string]$pn.InnerText
            if ($t -and $t.Trim().Length -gt 0) {
                $paragraphs += 1
                $texts.Add($t.Trim())
            }
        }
        $tables = @($doc.SelectNodes('//w:tbl', $ns)).Count
        $fullText = ($texts -join "`n")
        $chars = $fullText.Length
        foreach ($sec in @($RequiredSection)) {
            if ($sec -and -not $fullText.Contains($sec)) {
                $missingSections.Add($sec)
            }
        }
    } else {
        $wb = $parsedDocs['xl/workbook.xml']
        $ns = New-Object Xml.XmlNamespaceManager($wb.NameTable)
        $ns.AddNamespace('s', 'http://schemas.openxmlformats.org/spreadsheetml/2006/main')
        $sNodes = @($wb.SelectNodes('//s:sheets/s:sheet', $ns))
        foreach ($sn in $sNodes) {
            $nm = $sn.GetAttribute('name')
            if ($nm) { $sheets.Add($nm) }
        }
        $sharedStrings = New-Object System.Collections.Generic.List[string]
        $sstEntry = $zip.GetEntry('xl/sharedStrings.xml')
        if ($null -ne $sstEntry -and $sstEntry.Length -le 16777216) {
            $sstDoc = Parse-XmlSafe (Read-ZipTextSafe $sstEntry 16777216)
            $sstNs = New-Object Xml.XmlNamespaceManager($sstDoc.NameTable)
            $sstNs.AddNamespace('s', 'http://schemas.openxmlformats.org/spreadsheetml/2006/main')
            foreach ($si in @($sstDoc.SelectNodes('//s:si', $sstNs))) {
                $sharedStrings.Add([string]$si.InnerText)
            }
        }
        $textBuf = New-Object System.Collections.Generic.List[string]
        foreach ($en in $entries) {
            if ($en.FullName -match '^xl/worksheets/sheet\d+\.xml$' -and $en.Length -le 16777216) {
                $wsDoc = Parse-XmlSafe (Read-ZipTextSafe $en 16777216)
                $wsNs = New-Object Xml.XmlNamespaceManager($wsDoc.NameTable)
                $wsNs.AddNamespace('s', 'http://schemas.openxmlformats.org/spreadsheetml/2006/main')
                foreach ($row in @($wsDoc.SelectNodes('//s:sheetData/s:row', $wsNs))) {
                    $rowHasData = $false
                    foreach ($c in @($row.SelectNodes('s:c', $wsNs))) {
                        $valNode = $c.SelectSingleNode('s:v', $wsNs)
                        $isNode = $c.SelectSingleNode('s:is', $wsNs)
                        $ct = $c.GetAttribute('t')
                        $cellText = ''
                        if ($ct -eq 's' -and $null -ne $valNode) {
                            $idx = 0
                            if ([int]::TryParse($valNode.InnerText, [ref]$idx) -and $idx -ge 0 -and $idx -lt $sharedStrings.Count) {
                                $cellText = $sharedStrings[$idx]
                            }
                        } elseif ($null -ne $isNode) {
                            $cellText = [string]$isNode.InnerText
                        } elseif ($null -ne $valNode) {
                            $cellText = [string]$valNode.InnerText
                        }
                        if ($cellText -and $cellText.Trim().Length -gt 0) {
                            $rowHasData = $true
                            $chars += $cellText.Trim().Length
                            if ($textBuf.Count -lt 2000) { $textBuf.Add($cellText.Trim()) }
                        }
                    }
                    if ($rowHasData) { $rows += 1 }
                }
            }
        }
        $fullText = ($textBuf -join "`n")
        foreach ($rs in @($RequiredSheet)) {
            if ($rs -and -not ($sheets -contains $rs)) {
                $missingSheets.Add($rs)
            }
        }
        foreach ($sec in @($RequiredSection)) {
            if ($sec -and -not $fullText.Contains($sec)) {
                $missingSections.Add($sec)
            }
        }
    }

    $ok = (-not $hasMacros) -and (-not $hasExternalRels) -and ($missingSections.Count -eq 0) -and ($missingSheets.Count -eq 0)
    $errMsg = ''
    if ($hasMacros) { $errMsg = 'macros_rejected' }
    elseif ($hasExternalRels) { $errMsg = 'external_rels_rejected' }
    elseif ($missingSheets.Count -gt 0) { $errMsg = 'missing_sheets' }
    elseif ($missingSections.Count -gt 0) { $errMsg = 'missing_sections' }

    $out = [ordered]@{
        ok                = $ok
        format            = $fmt
        entries_count     = $entriesCount
        chars             = $chars
        paragraphs        = $paragraphs
        tables            = $tables
        sheets            = @($sheets)
        rows              = $rows
        has_macros        = $hasMacros
        has_external_rels = $hasExternalRels
        missing_sections  = @($missingSections)
        missing_sheets    = @($missingSheets)
        text_sample_len   = $fullText.Length
        error             = $errMsg
    }
    Write-Output ($out | ConvertTo-Json -Depth 5 -Compress)
    if (-not $ok) { exit 1 }
    exit 0
} catch {
    Emit-Failure $fmt 'invalid_office_container'
} finally {
    if ($null -ne $zip) { $zip.Dispose() }
}
