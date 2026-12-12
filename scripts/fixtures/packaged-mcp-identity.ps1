param(
    [Parameter(Mandatory=$true)][int]$TargetPid,
    [Parameter(Mandatory=$true)][guid]$Token,
    [Parameter(Mandatory=$true)][ValidateSet('wrapper','leaf')][string]$Role,
    [string]$ExpectedStartedAt,
    [switch]$Stop
)
$ErrorActionPreference = 'Stop'
$methods = @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class FixtureProcess {
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern bool TerminateProcess(SafeProcessHandle handle, uint exitCode);
}
'@
function Status([string]$state) { @{ state = $state } | ConvertTo-Json -Compress }
try { $process = [Diagnostics.Process]::GetProcessById($TargetPid) }
catch [ArgumentException] { Status 'missing'; return }
try {
    # Keep the opened process object through verification and termination, not just its PID.
    try {
        $handle = $process.SafeHandle
        $startedAt = $process.StartTime.ToUniversalTime().Ticks.ToString()
    } catch {
        if ($process.HasExited) { Status 'missing'; return }
        throw
    }
    if ($process.HasExited) { Status 'missing'; return }
    if ($ExpectedStartedAt -and $ExpectedStartedAt -ne $startedAt) { Status 'reused'; return }
    # A live handle with the same PID and creation time identifies the previously
    # attested instance. Query its command again only before a destructive action.
    if ($ExpectedStartedAt -and !$Stop) {
        @{ state = 'owned'; pid = $TargetPid; startedAt = $startedAt } | ConvertTo-Json -Compress
        return
    }
    $entry = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $TargetPid"
    if ($process.HasExited) { Status 'missing'; return }
    if (!$entry -or !$entry.CommandLine) { throw "Cannot verify the identity of live PID $TargetPid" }
    $command = $entry.CommandLine
    if (!$command.Contains($Token.ToString()) -or
        !$command.Contains('packaged-mcp-wrapper.mjs') -or
        $command -notmatch ('\s' + $Role + '\s')) {
        if ($ExpectedStartedAt) { throw "Unexpected command line for identified live PID $TargetPid" }
        Status 'foreign'; return
    }
    if ($Stop) {
        if (!$ExpectedStartedAt) { throw 'Termination requires a previously observed start time' }
        Add-Type -TypeDefinition $methods
        if (!$process.HasExited -and ![FixtureProcess]::TerminateProcess($handle, 94)) {
            if (!$process.HasExited) { throw 'Could not terminate owned fixture process' }
        }
        if (!$process.WaitForExit(5000)) { throw 'Owned fixture process still running' }
        Status 'missing'
    } else {
        @{ state = 'owned'; pid = $TargetPid; parentPid = $entry.ParentProcessId; startedAt = $startedAt } | ConvertTo-Json -Compress
    }
} finally { $process.Dispose() }
