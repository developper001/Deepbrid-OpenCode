# Detached, bounded restart of the OpenCode service.
# Returns immediately; the restart runs in a hidden pwsh process.
# Usage: & .\tools\opencode-service-restart.ps1 [-Wait] [-TimeoutSeconds 90]

param(
    [switch]$Wait,
    [int]$TimeoutSeconds = 90
)

# Make sure the Deepbrid key is available to the restarted service even when
# this script is invoked from a shell that did not inherit it.
if (-not $env:DEEPBRID_API_KEY) {
    $userKey = [Environment]::GetEnvironmentVariable('DEEPBRID_API_KEY', 'User')
    if ($userKey) {
        $env:DEEPBRID_API_KEY = $userKey
        Write-Host "Loaded DEEPBRID_API_KEY from User environment ($($userKey.Length) chars)."
    } else {
        Write-Warning "DEEPBRID_API_KEY is not set in User or process environment. The restarted service may fail to authenticate."
    }
}

$command = "opencode service restart"

# Wrap the restart in a bounded timeout so a hung service cannot block forever.
$wrapped = @"
`$ErrorActionPreference = 'Stop'
`$proc = Start-Process -FilePath 'opencode' -ArgumentList 'service','restart' -PassThru -WindowStyle Hidden
if (-not `$proc.WaitForExit($($TimeoutSeconds * 1000))) {
    try { `$proc.Kill() } catch {}
    Write-Host 'opencode service restart timed out after $TimeoutSeconds seconds.'
    exit 1
}
exit `$proc.ExitCode
"@

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = 'pwsh'
$psi.Arguments = "-NoProfile -NonInteractive -Command `"$wrapped`""
$psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
$psi.UseShellExecute = $true

$proc = [System.Diagnostics.Process]::Start($psi)
Write-Host "Restart launched (PID $($proc.Id)). Timeout: $TimeoutSeconds s."

if ($Wait) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 2
        try {
            $status = & opencode service status 2>&1
            if ($status -match 'http://') {
                Write-Host "Service ready: $status"
                exit 0
            }
        } catch {}
    }
    Write-Warning "Timed out waiting for service. Run 'opencode service status' to check."
    exit 1
} else {
    Write-Host "Run 'opencode service status' to verify. Use -Wait to block until ready."
}
