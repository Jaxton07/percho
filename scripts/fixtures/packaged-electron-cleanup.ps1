param(
    [Parameter(Mandatory=$true)][int]$TargetPid,
    [Parameter(Mandatory=$true)][string]$Executable,
    [Parameter(Mandatory=$true)][string]$Profile,
    [switch]$RootExited
)
$ErrorActionPreference = 'Stop'
$marker = '--user-data-dir=' + $Profile
$exeName = [IO.Path]::GetFileName($Executable).Replace("'", "''")
# If the observed root has exited and no same-image process exists, there is
# nothing to identify. Avoid compiling interop or cold-starting WMI on this path.
if ($RootExited -and !(Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($Executable)) -ErrorAction SilentlyContinue)) { return }
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class OwnedElectron {
    [DllImport("shell32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    private static extern IntPtr CommandLineToArgvW(string commandLine, out int count);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("kernel32.dll", SetLastError=true)]
    public static extern bool TerminateProcess(SafeProcessHandle handle, uint exitCode);

    public static bool HasArgument(string commandLine, string expected) {
        int count;
        IntPtr argv = CommandLineToArgvW(commandLine, out count);
        if (argv == IntPtr.Zero) throw new Win32Exception();
        try {
            for (int i = 1; i < count; i++) {
                string arg = Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, i * IntPtr.Size));
                if (String.Equals(arg, expected, StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        } finally { LocalFree(argv); }
    }
}
'@
# Native argv parsing accepts both --user-data-dir="path with spaces" and
# "--user-data-dir=path with spaces", without matching substrings in other arguments.
function HasProfile($entry) {
    return ($entry.CommandLine -and [OwnedElectron]::HasArgument($entry.CommandLine, $marker))
}
function OwnsProfile($entry) {
    return ($entry.ExecutablePath -eq $Executable -and (HasProfile $entry))
}
function IsCandidate($entry) {
    return ((HasProfile $entry) -or ($entry.ExecutablePath -eq $Executable -and !$entry.CommandLine))
}
function CloseOwnedProcess([int]$id) {
    try { $process = [Diagnostics.Process]::GetProcessById($id) }
    catch [ArgumentException] { return }
    try {
        # Open before inspecting CIM; terminate this handle, not a pid looked up again later.
        try { $handle = $process.SafeHandle }
        catch { if ($process.HasExited) { return }; throw }
        if ($process.HasExited) { return }
        $entry = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $id"
        if ($process.HasExited) { return }
        if (!$entry -or !(OwnsProfile $entry)) { throw "Cannot identify live Electron PID $id" }
        if (![OwnedElectron]::TerminateProcess($handle, 94) -and !$process.HasExited) {
            throw "Could not terminate owned Electron PID $id"
        }
        if (!$process.WaitForExit(3000)) { throw "Owned Electron PID $id did not exit" }
    } finally { $process.Dispose() }
}
# Use the image name only to narrow CIM enumeration. Capture known candidate PIDs
# before stopping the main process; then check for any remaining private-profile processes.
$filter = "Name = '$exeName'"
$known = @(Get-CimInstance -ClassName Win32_Process -Filter $filter | Where-Object {
    (IsCandidate $_) -or (!$RootExited -and $_.ParentProcessId -eq $TargetPid)
} | ForEach-Object { $_.ProcessId })
$failures = @()
if (!$RootExited) {
    try { CloseOwnedProcess $TargetPid }
    catch { $failures += $_.Exception.Message }
}
$remaining = @(Get-CimInstance -ClassName Win32_Process -Filter $filter | Where-Object {
    IsCandidate $_
} | ForEach-Object { $_.ProcessId })
foreach ($id in (($known + $remaining) | Sort-Object -Unique)) {
    if ($id -eq $TargetPid -and !$RootExited) { continue }
    try { CloseOwnedProcess $id }
    catch { $failures += $_.Exception.Message }
}
if (Get-CimInstance -ClassName Win32_Process -Filter $filter | Where-Object { IsCandidate $_ }) {
    $failures += 'Owned Electron processes still running'
}
if ($failures.Count) { throw ($failures -join '; ') }
