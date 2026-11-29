param(
    [string]$ProjectRoot = (Split-Path -Parent $PSScriptRoot),
    [switch]$SkipPublishedCheck
)

# Read-only local verification. Release binaries and reports are not stored in Git.
$ErrorActionPreference = 'Stop'
$project = (Resolve-Path -LiteralPath $ProjectRoot).Path
$dist = (Resolve-Path -LiteralPath (Join-Path $project 'dist')).Path
$package = Get-Content -LiteralPath (Join-Path $project 'package.json') -Raw | ConvertFrom-Json
$version = $package.version
$fileName = "Gaia.Reading.$version.exe"
$executable = Join-Path $dist $fileName
$script:distChecks = 0

function Assert-Dist([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
    $script:distChecks++
}

function Test-ReleaseFile([string]$Path, [string]$Version) {
    Assert-Dist (Test-Path -LiteralPath $Path -PathType Leaf) "Missing executable: $Path"
    $notesPath = Join-Path $project "RELEASE_NOTES_$Version.md"
    $notes = Get-Content -LiteralPath $notesPath -Raw
    $expectedHash = [regex]::Match($notes, 'SHA-256：`([A-F0-9]{64})`').Groups[1].Value
    $expectedSize = [regex]::Match($notes, '文件大小：([\d,]+) 字节').Groups[1].Value.Replace(',', '')
    Assert-Dist ($expectedHash.Length -eq 64 -and $expectedSize.Length -gt 0) "Missing release checksum or size: $notesPath"
    $file = Get-Item -LiteralPath $Path
    Assert-Dist ($file.Length -eq [long]$expectedSize) "Executable size mismatch: $Path"
    Assert-Dist ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -eq $expectedHash) "Executable checksum mismatch: $Path"
    Assert-Dist ($file.VersionInfo.ProductVersion -eq $Version) "Executable version mismatch: $Path"
}

$entries = @(Get-ChildItem -LiteralPath $dist -Force)
$actualEntries = @($entries | ForEach-Object Name | Sort-Object)
foreach ($directory in @('archive', 'previews', 'reports')) {
    Assert-Dist (Test-Path -LiteralPath (Join-Path $dist $directory) -PathType Container) "Missing dist directory: $directory"
}
Assert-Dist (@($entries | Where-Object { -not $_.PSIsContainer -and $_.Name -ne $fileName }).Count -eq 0) 'dist root can only contain the current release file'
Assert-Dist (-not ((Get-Item -LiteralPath $dist -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) 'dist cannot be a reparse point'
Assert-Dist (@(Get-ChildItem -LiteralPath $dist -Force -Recurse -Attributes ReparsePoint).Count -eq 0) 'dist cannot contain reparse points'
Test-ReleaseFile $executable $version

$archive = @(Get-ChildItem -LiteralPath (Join-Path $dist 'archive') -Force)
Assert-Dist ($archive.Count -gt 0) 'Keep a previous release for rollback'
foreach ($file in $archive) {
    $match = [regex]::Match($file.Name, '^Gaia\.Reading\.(\d+\.\d+\.\d+)\.exe$')
    Assert-Dist (-not $file.PSIsContainer -and $match.Success) "Unexpected archive item: $($file.Name)"
    $archivedVersion = $match.Groups[1].Value
    Assert-Dist ([version]$archivedVersion -lt [version]$version) 'Rollback release must be older than the current version'
    Test-ReleaseFile $file.FullName $archivedVersion
}

$reportRoot = Join-Path $dist "reports\$version"
foreach ($suite in @('reader-ui', 'mobi-images', 'epub-font', 'mobi-reading', 'chinese-models', 'page-turn', 'ai-reading', 'book-drop')) {
    $suiteRoot = Join-Path $reportRoot $suite
    if ($suite -ne 'reader-ui' -and -not (Test-Path -LiteralPath $suiteRoot)) { continue }
    $report = Get-Content -LiteralPath (Join-Path $suiteRoot 'report.json') -Raw | ConvertFrom-Json
    Assert-Dist ($report.passed -eq $true) "Archived $suite checks did not pass"
    # Reports preserve the original run paths; archived images keep their names.
    foreach ($shot in $report.screenshots) {
        Assert-Dist (Test-Path -LiteralPath (Join-Path $suiteRoot ([IO.Path]::GetFileName($shot))) -PathType Leaf) "Missing archived screenshot: $shot"
    }
}
$payloadReport = Get-Content -LiteralPath (Join-Path $reportRoot 'release\payload-check.json') -Raw | ConvertFrom-Json
Assert-Dist ($payloadReport.passed -eq $true -and $payloadReport.version -eq $version) 'Packaged source verification failed'
$portableReport = Get-Content -LiteralPath (Join-Path $reportRoot 'release\portable-check.json') -Raw | ConvertFrom-Json
Assert-Dist ($portableReport.passed -eq $true -and $portableReport.runtime.version -eq $version -and $portableReport.runtime.packaged -eq $true) 'Portable executable smoke did not pass'
Assert-Dist ($portableReport.runtime.asarSha256 -eq $payloadReport.asarSha256) 'Running portable source differs from the verified package'
$mobiReport = Get-Content -LiteralPath (Join-Path $reportRoot 'release\portable-mobi-check.json') -Raw | ConvertFrom-Json
Assert-Dist ($mobiReport.passed -eq $true -and $mobiReport.runtime.version -eq $version -and $mobiReport.runtime.packaged -eq $true) 'Packaged MOBI image checks did not pass'
Assert-Dist ($mobiReport.runtime.asarSha256 -eq $payloadReport.asarSha256) 'Packaged MOBI checks used a different payload'
$imageAudit = if ($mobiReport.realBook) { $mobiReport.realBook } else { $mobiReport.generatedBook }
Assert-Dist ($imageAudit.images -gt 0 -and @($imageAudit.failures).Count -eq 0) 'Packaged reader has failed MOBI images'
Assert-Dist (@($mobiReport.pageTurns).Count -gt 0 -and @($mobiReport.pageTurns | Where-Object { $_.moves -ne 1 -or $_.held }).Count -eq 0) 'Packaged arrow-key short presses did not turn exactly once'
if (-not $SkipPublishedCheck) {
    $releaseReport = Get-Content -LiteralPath (Join-Path $reportRoot 'release\published-check.json') -Raw | ConvertFrom-Json
    Assert-Dist ($releaseReport.passed -eq $true -and $releaseReport.tag -eq "v$version") 'Missing successful publication verification'
    Assert-Dist ((Get-FileHash -LiteralPath $executable).Hash -eq $releaseReport.sha256) 'Local exe differs from the published release'
}
$preview = Join-Path $dist "previews\$version\reader-epub-fullscreen-turn.png"
Assert-Dist ((Test-Path -LiteralPath $preview -PathType Leaf) -and (Get-Item -LiteralPath $preview).Length -gt 0) 'Missing fullscreen page-turn preview'

$desktop = [Environment]::GetFolderPath('Desktop')
$desktopExecutable = Join-Path $desktop $fileName
Assert-Dist (-not (Test-Path -LiteralPath $desktopExecutable)) 'Desktop must contain only the shortcut, not a copy of this exe'
$shortcutPath = Join-Path $desktop "Gaia.Reading.$version.lnk"
Assert-Dist (Test-Path -LiteralPath $shortcutPath -PathType Leaf) 'Desktop shortcut is missing'
$shortcutShell = New-Object -ComObject WScript.Shell
$shortcut = $shortcutShell.CreateShortcut($shortcutPath)
Assert-Dist ($shortcut.TargetPath -eq $executable) 'Desktop shortcut must point at the exe in dist'
Assert-Dist ($shortcut.WorkingDirectory -eq $dist) 'Desktop shortcut working directory must be dist'
Assert-Dist ($shortcut.IconLocation -eq ($executable + ',0')) 'Desktop shortcut icon must point at the exe in dist'

[ordered]@{
    Passed = $true
    Checks = $script:distChecks
    Version = $version
    PublicationVerified = -not $SkipPublishedCheck
    Executable = $executable
    Shortcut = $shortcutPath
    TopLevelEntries = $actualEntries
} | ConvertTo-Json -Depth 3
