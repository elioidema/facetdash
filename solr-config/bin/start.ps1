param(
    [int]$Port = 0,
    [string]$Heap = "",
    [string]$ProjectsDir = "",
    [switch]$Foreground
)

$ErrorActionPreference = "Stop"
$EngineDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ConfigFile = Join-Path $EngineDir "config.yaml"

# Parse simple key: value config.yaml (strips inline # comments, zero dependencies)
$Cfg = @{ port = 8080; heap = "3g"; projects_dir = "../projects" }
if (Test-Path $ConfigFile) {
    Get-Content $ConfigFile | ForEach-Object {
        if ($_ -match '^\s*([a-zA-Z0-9_]+)\s*:\s*(.+?)\s*$') {
            $k = $Matches[1]
            $v = ($Matches[2] -replace '\s+#.*$', '').Trim().Trim('"', "'")
            if ($v) { $Cfg[$k] = $v }
        }
    }
}

if ($Port -eq 0) {
    $Port = if ($env:PORT) { [int]$env:PORT } else { [int]$Cfg["port"] }
}
if (-not $Heap) {
    $Heap = if ($env:HEAP) { $env:HEAP } else { $Cfg["heap"] }
}
if (-not $ProjectsDir) {
    if ($env:FACETDASH_PROJECTS_DIR) {
        $ProjectsDir = $env:FACETDASH_PROJECTS_DIR
    } elseif ([System.IO.Path]::IsPathRooted($Cfg["projects_dir"])) {
        $ProjectsDir = $Cfg["projects_dir"]
    } else {
        $ProjectsDir = Join-Path $EngineDir $Cfg["projects_dir"]
    }
}
if (-not (Test-Path $ProjectsDir)) { New-Item -ItemType Directory -Force -Path $ProjectsDir | Out-Null }
$ProjectsDir = (Resolve-Path $ProjectsDir).Path
$UiDir = (Resolve-Path (Join-Path $EngineDir "ui")).Path
$RuntimeDir = (Resolve-Path (Join-Path $EngineDir "runtime")).Path
$SolrCmd = Join-Path $EngineDir "solr\bin\solr.cmd"

# Forward slashes avoid Windows backslash escaping issues inside Java system properties / Jetty XML.
# solr.cmd rejects embedded quotes inside -a/%SOLR_ADDL_ARGS%, so paths with spaces are converted
# to Windows 8.3 short paths (or rejected cleanly if 8.3 short names are disabled on the volume).
function Resolve-SolrSafePath([string]$PathValue, [string]$Label) {
    $resolved = $PathValue
    if ($resolved -match '\s') {
        $short = $null
        try {
            $fso = New-Object -ComObject Scripting.FileSystemObject
            $short = $fso.GetFolder($resolved).ShortPath
        } catch {
            $short = $null
        }
        if ($short -and ($short -notmatch '\s')) {
            $resolved = $short
        } else {
            throw "$Label path '$PathValue' contains spaces and 8.3 short names are disabled on this drive. Move FacetDash (or set projects_dir) to a path without spaces."
        }
    }
    return ($resolved -replace '\\', '/')
}

$EngineProp   = Resolve-SolrSafePath $EngineDir "Engine"
$ProjectsProp = Resolve-SolrSafePath $ProjectsDir "Projects"
$UiProp       = Resolve-SolrSafePath $UiDir "UI"
$RuntimeProp  = Resolve-SolrSafePath $RuntimeDir "Runtime"

Write-Host "== Starting FacetDash (Apache Solr + Zero-Build Explorer UI) =="
Write-Host "   Engine:   $EngineDir"
Write-Host "   Projects: $ProjectsDir"
Write-Host "   URL:      http://localhost:$Port/"
Write-Host "   Solr UI:  http://localhost:$Port/solr/"
Write-Host "   Heap:     $Heap"

$JavaOpts = "-Dfacetdash.engine.dir=$EngineProp -Dfacetdash.projects.dir=$ProjectsProp -Dfacetdash.ui.dir=$UiProp"
$env:SOLR_LOGS_DIR = Join-Path $RuntimeDir "pids"
if (-not $env:SOLR_SECURITY_MANAGER_ENABLED) {
    $env:SOLR_SECURITY_MANAGER_ENABLED = "false"
}
if ($env:FACETDASH_SOLR_USER -and $env:FACETDASH_SOLR_PASS -and (-not $env:SOLR_AUTH_TYPE)) {
    $env:SOLR_AUTH_TYPE = "basic"
    $env:SOLR_AUTHENTICATION_OPTS = "-Dbasicauth=$($env:FACETDASH_SOLR_USER):$($env:FACETDASH_SOLR_PASS)"
}

if ($Foreground) {
    & $SolrCmd start -f -p $Port -m $Heap -s $RuntimeProp -a $JavaOpts
} else {
    & $SolrCmd start -p $Port -m $Heap -s $RuntimeProp -a $JavaOpts
}
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "== Ready! Open http://localhost:$Port/ in your browser =="
