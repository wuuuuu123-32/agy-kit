param([string]$Path)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip=[IO.Compression.ZipFile]::OpenRead($Path)
try {
  $parts=@('[Content_Types].xml','_rels/.rels')
  if ($Path.EndsWith('.docx')) { $parts+='word/document.xml' }
  elseif ($Path.EndsWith('.xlsx')) { $parts+=@('xl/workbook.xml','xl/worksheets/sheet1.xml') }
  else { exit 1 }
  $settings=New-Object Xml.XmlReaderSettings
  $settings.DtdProcessing='Prohibit'
  $settings.XmlResolver=$null
  $settings.MaxCharactersInDocument=16777216
  $settings.CloseInput=$true
  foreach($part in $parts) {
    $item=$zip.GetEntry($part)
    if (!$item -or $item.Length -gt 16777216) { exit 1 }
    $reader=[Xml.XmlReader]::Create($item.Open(),$settings)
    try {
      $null=$reader.MoveToContent()
      $names=@{'[Content_Types].xml'='Types';'_rels/.rels'='Relationships';'word/document.xml'='document';'xl/workbook.xml'='workbook';'xl/worksheets/sheet1.xml'='worksheet'}
      if ($names[$part] -ne $reader.LocalName) { exit 1 }
      while($reader.Read()) {}
    } finally { $reader.Dispose() }
  }
} finally { $zip.Dispose() }
'VALID'
