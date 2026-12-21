<#
.SYNOPSIS
ETL01 scheduled task runner for \SPL\ProcureFlow-* jobs.
Runs under NT AUTHORITY\SYSTEM, decrypts LocalMachine DPAPI secret bundle,
and executes either the ProcureFlow self-host BFF function endpoint or direct
DB01 TLSv1.3 SQL maintenance (audit-purge).
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("ingest-supplier-email", "escalate-overdue-pos", "notify-sla-breach", "sync-directory", "activate-future-prices", "audit-purge")]
    [string]$Job,
    [string]$AppBaseUrl = "https://procureflow-app-spl.azurewebsites.net",
    [string]$SecretDpapiPath = "C:\ProgramData\SPL\PlatformOps\secrets\procureflow\procureflow_etl.dpapi.json",
    [string]$DbHost = "SPL-BMD-DB01.spl.local",
    [string]$DbName = "procureflow",
    [string]$CaCertPath = "C:\ProgramData\SPL\PlatformOps\certs\db01-ca.crt"
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Security

function Unprotect-DpapiString([string]$b64) {
    $encBytes = [Convert]::FromBase64String($b64)
    $rawBytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
        $encBytes, $null, [System.Security.Cryptography.DataProtectionScope]::LocalMachine
    )
    return [System.Text.Encoding]::UTF8.GetString($rawBytes)
}

if (-not (Test-Path $SecretDpapiPath)) {
    throw "DPAPI secret bundle missing: $SecretDpapiPath"
}
$bundle = Get-Content $SecretDpapiPath -Raw -Encoding UTF8 | ConvertFrom-Json

if ($Job -eq "audit-purge") {
    $dbPass = Unprotect-DpapiString $bundle.db_etl_password_dpapi
    $env:PGPASSWORD = $dbPass
    try {
        $py = "C:\Program Files\SPL-DataOps\venv\Scripts\python.exe"
        $code = @"
import os, psycopg
dsn = f"host=$DbHost port=5432 dbname=$DbName user=procureflow_etl_worker password={os.environ['PGPASSWORD']} sslmode=verify-full sslrootcert=$CaCertPath"
with psycopg.connect(dsn) as conn:
    with conn.cursor() as cur:
        cur.execute("SELECT public.purge_system_audit_logs(90);")
        conn.commit()
print("audit-purge: OK")
"@
        & $py -c $code
        if ($LASTEXITCODE -ne 0) { throw "audit-purge failed with exit code $LASTEXITCODE" }
    } finally {
        Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
    }
    exit 0
}

$cronSecret = Unprotect-DpapiString $bundle.internal_cron_secret_dpapi
$endpoint = "$($AppBaseUrl.TrimEnd('/'))/api/functions/$Job"
$headers = @{
    "Authorization" = "Bearer $cronSecret"
    "Content-Type"  = "application/json"
}

$resp = Invoke-RestMethod -Uri $endpoint -Method Post -Headers $headers -Body "{}" -TimeoutSec 180
Write-Output ("[{0}] {1} => {2}" -f (Get-Date -Format "o"), $Job, ($resp | ConvertTo-Json -Compress -Depth 4))
