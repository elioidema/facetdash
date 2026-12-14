param(
    [int]$Port = 0
)

$ErrorActionPreference = "Stop"
$EngineDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ConfigFile = Join-Path $EngineDir "config.yaml"

if ($Port -eq 0) {
    if ($env:PORT) {
        $Port = [int]$env:PORT
    } else {
        $Port = 8080
        if (Test-Path $ConfigFile) {
            Get-Content $ConfigFile | ForEach-Object {
                if ($_ -match '^\s*port\s*:\s*(.+?)\s*$') {
                    $v = ($Matches[1] -replace '\s+#.*$', '').Trim().Trim('"', "'")
                    if ($v -match '^\d+$') { $Port = [int]$v }
                }
            }
        }
    }
}

$SolrCmd = Join-Path $EngineDir "solr\bin\solr.cmd"
Write-Host "== Stopping FacetDash on port $Port =="
& $SolrCmd stop -p $Port
