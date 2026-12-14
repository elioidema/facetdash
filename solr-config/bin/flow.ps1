param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$FlowArgs
)

$ErrorActionPreference = "Stop"
$EngineDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ConfigFile = Join-Path $EngineDir "config.yaml"

$Cfg = @{ port = 8080; projects_dir = "../projects" }
if (Test-Path $ConfigFile) {
    Get-Content $ConfigFile | ForEach-Object {
        if ($_ -match '^\s*([a-zA-Z0-9_]+)\s*:\s*(.+?)\s*$') {
            $k = $Matches[1]
            $v = ($Matches[2] -replace '\s+#.*$', '').Trim().Trim('"', "'")
            if ($v) { $Cfg[$k] = $v }
        }
    }
}

$Port = if ($env:PORT) { $env:PORT } else { $Cfg["port"] }
if ($env:FACETDASH_PROJECTS_DIR) {
    $ProjectsDir = $env:FACETDASH_PROJECTS_DIR
} elseif ([System.IO.Path]::IsPathRooted($Cfg["projects_dir"])) {
    $ProjectsDir = $Cfg["projects_dir"]
} else {
    $ProjectsDir = Join-Path $EngineDir $Cfg["projects_dir"]
}
if (-not (Test-Path $ProjectsDir)) { New-Item -ItemType Directory -Force -Path $ProjectsDir | Out-Null }
$ProjectsDir = (Resolve-Path $ProjectsDir).Path
$SolrUrl = if ($env:FACETDASH_SOLR_URL) { $env:FACETDASH_SOLR_URL } else { "http://localhost:$Port/solr" }
$FlowJar = Join-Path $EngineDir "app\facetdash-flow.jar"

$env:FACETDASH_PROJECTS_DIR = $ProjectsDir
$env:FACETDASH_SOLR_URL = $SolrUrl
$env:FACETDASH_DRIVERS_DIR = Join-Path $EngineDir "app\drivers"

& java -Xmx1g -jar $FlowJar @FlowArgs
exit $LASTEXITCODE
