[CmdletBinding()]
param(
    [string]$LocalRepoDir = "media_cache/self_capture",
    [string]$RemoteUrl = "",
    [string]$Proxy = "",
    [string]$SshHost = "",
    [string]$RemoteDataDir = ""
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$TargetDir = if ([System.IO.Path]::IsPathRooted($LocalRepoDir)) {
    $LocalRepoDir
} else {
    Join-Path $ProjectRoot $LocalRepoDir
}

if ($SshHost -and $RemoteDataDir) {
    Write-Host "[pull] Direct SSH pull from ${SshHost}:${RemoteDataDir} -> $TargetDir"
    New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
    $cleanRemoteDataDir = $RemoteDataDir.TrimEnd('/')
    $wslSrc = "${SshHost}:${cleanRemoteDataDir}/sessions/"
    $wslDst = (wsl wslpath -a ($TargetDir -replace '\\', '/')).Trim() + "/"
    $rsyncArgs = @(
        "rsync", "-avh", "--partial",
        "--exclude=raw_events.jsonl",
        "--exclude=*.tmp*",
        "--exclude=*.corrupt-tail.bin",
        $wslSrc, $wslDst
    )
    & wsl @rsyncArgs
    if ($LASTEXITCODE -ne 0) {
        throw "wsl rsync failed with exit code $LASTEXITCODE"
    }
    Write-Host "[pull] Direct SSH sync finished cleanly."
    exit 0
}

$gitArgs = @()
if ($Proxy) {
    $gitArgs += @("-c", "http.proxy=$Proxy", "-c", "https.proxy=$Proxy")
}

if (-not (Test-Path (Join-Path $TargetDir ".git"))) {
    if (-not $RemoteUrl) {
        throw "Target $TargetDir is not a git repo yet. Pass -RemoteUrl https://github.com/TheKismetDevil/project-hisame-assets.git to clone it first."
    }
    $parentDir = Split-Path -Parent $TargetDir
    if ($parentDir) {
        New-Item -ItemType Directory -Force -Path $parentDir | Out-Null
    }
    Write-Host "[pull] Cloning $RemoteUrl -> $TargetDir"
    & git @gitArgs clone $RemoteUrl $TargetDir
    if ($LASTEXITCODE -ne 0) {
        throw "git clone failed with exit code $LASTEXITCODE"
    }
    exit 0
}

Write-Host "[pull] Updating $TargetDir via git pull --ff-only"
& git -C $TargetDir @gitArgs pull --ff-only
if ($LASTEXITCODE -ne 0) {
    throw "git pull --ff-only failed with exit code $LASTEXITCODE"
}
Write-Host "[pull] Done."
