param([int]$RunnerId, [int]$HostId)
$ErrorActionPreference = 'Stop'
$runner = Get-Process -Id $RunnerId
$server = Get-Process -Id $HostId
$runnerStart = $runner.TotalProcessorTime
$hostStart = $server.TotalProcessorTime
$peak = $runnerPeak = $hostPeak = $samples = 0
do {
    $runner.Refresh()
    $server.Refresh()
    $r = $runner.WorkingSet64
    $h = $server.WorkingSet64
    $peak = [Math]::Max([long]$peak, $r + $h)
    $runnerPeak = [Math]::Max([long]$runnerPeak, $r)
    $hostPeak = [Math]::Max([long]$hostPeak, $h)
    if (++$samples -eq 1) { [Console]::WriteLine('ready') }
    if ([IO.File]::Exists('stop')) { break }
    [Threading.Thread]::Sleep(10)
} while (!$runner.HasExited -and !$server.HasExited)
@{
    samples = $samples
    peakMiB = $peak / 1MB
    runnerPeakMiB = $runnerPeak / 1MB
    hostPeakMiB = $hostPeak / 1MB
    runnerCpuMs = ($runner.TotalProcessorTime - $runnerStart).TotalMilliseconds
    hostCpuMs = ($server.TotalProcessorTime - $hostStart).TotalMilliseconds
} | ConvertTo-Json -Compress
