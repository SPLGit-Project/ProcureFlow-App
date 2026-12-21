<#
.SYNOPSIS
Registers the 6 ProcureFlow scheduled tasks on SPL-BMD-ETL01 under \SPL\ProcureFlow-*.
All tasks run under NT AUTHORITY\SYSTEM (decoupled from human AD password rotation)
and decrypt LocalMachine DPAPI secrets from C:\ProgramData\SPL\PlatformOps\secrets\procureflow\.
Tasks are created DISABLED by default until the cutover flip (-Enable to activate).
#>
[CmdletBinding()]
param(
    [string]$AppBaseUrl = "https://procureflow-app-spl.azurewebsites.net",
    [string]$SecretDpapiPath = "C:\ProgramData\SPL\PlatformOps\secrets\procureflow\procureflow_etl.dpapi.json",
    [string]$RunnerScript = "D:\SPL\pipeline\releases\procureflow\Invoke-ProcureFlowJob.ps1",
    [switch]$Enable
)

$ErrorActionPreference = "Stop"

$jobs = @(
    @{ Name = "ProcureFlow-Supplier-SOH-Ingest";      Job = "ingest-supplier-email";  IntervalMinutes = 15; DailyTime = $null },
    @{ Name = "ProcureFlow-Escalate-Overdue-POs";     Job = "escalate-overdue-pos";   IntervalMinutes = 60; DailyTime = $null },
    @{ Name = "ProcureFlow-SLA-Breach-Check";         Job = "notify-sla-breach";      IntervalMinutes = 60; DailyTime = $null },
    @{ Name = "ProcureFlow-Directory-Sync";           Job = "sync-directory";         IntervalMinutes = $null; DailyTime = "12:00" },
    @{ Name = "ProcureFlow-Activate-Future-Prices";   Job = "activate-future-prices"; IntervalMinutes = $null; DailyTime = "12:05" },
    @{ Name = "ProcureFlow-Audit-Purge";              Job = "audit-purge";            IntervalMinutes = $null; DailyTime = "11:00" }
)

foreach ($j in $jobs) {
    $argStr = "-NoProfile -ExecutionPolicy Bypass -File `"$RunnerScript`" -Job $($j.Job) -AppBaseUrl `"$AppBaseUrl`" -SecretDpapiPath `"$SecretDpapiPath`""
    $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $argStr
    if ($j.IntervalMinutes) {
        $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) `
            -RepetitionInterval (New-TimeSpan -Minutes $j.IntervalMinutes) `
            -RepetitionDuration (New-TimeSpan -Days 3650)
    } else {
        $trigger = New-ScheduledTaskTrigger -Daily -At $j.DailyTime
    }
    $principal = New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\SYSTEM" -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 20)
    Register-ScheduledTask -TaskPath "\SPL\" -TaskName $j.Name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    if (-not $Enable) {
        Disable-ScheduledTask -TaskPath "\SPL\" -TaskName $j.Name | Out-Null
    }
    Write-Host "Registered \SPL\$($j.Name) (Enabled=$($Enable.IsPresent))"
}
