param([int]$RunnerId, [int]$HostId, [switch]$Tree)
$ErrorActionPreference = 'Stop'
$runner = Get-Process -Id $RunnerId
$server = Get-Process -Id $HostId
$children = @{}
$treePeak = 0L
$null = $server.Handle
$runnerStart = $runner.TotalProcessorTime
$hostStart = $server.TotalProcessorTime
$peak = $runnerPeak = $hostPeak = $samples = 0
do {
    if ($server.HasExited) { break }
    $runner.Refresh()
    $server.Refresh()
    $r = $runner.WorkingSet64
    $h = $server.WorkingSet64
    $peak = [Math]::Max([long]$peak, $r + $h)
    $runnerPeak = [Math]::Max([long]$runnerPeak, $r)
    $hostPeak = [Math]::Max([long]$hostPeak, $h)
    if ($Tree) {
        foreach ($file in [IO.Directory]::EnumerateFiles('.', '*.pid')) {
            $childId = [int][IO.Path]::GetFileNameWithoutExtension($file).Split('-')[1]
            if (!$children.ContainsKey($childId)) {
                try {
                    $child = [Diagnostics.Process]::GetProcessById($childId)
                    $null = $child.Handle
                    $children[$childId] = $child
                    [IO.File]::WriteAllText("$childId.sampled", '')
                } catch [ArgumentException], [InvalidOperationException] { continue }
            }
        }
        $total = $r + $h
        foreach ($child in $children.Values) {
            $child.Refresh()
            if (!$child.HasExited) {
                try { $total += $child.WorkingSet64 } catch [InvalidOperationException] { continue }
            }
        }
        $treePeak = [Math]::Max($treePeak, $total)
    }
    if (++$samples -eq 1) { [Console]::WriteLine('ready') }
    if ([IO.File]::Exists('stop')) { break }
    [Threading.Thread]::Sleep(10)
} while (!$runner.HasExited -and !$server.HasExited)
$result = @{
    samples = $samples
    peakMiB = $peak / 1MB
    runnerPeakMiB = $runnerPeak / 1MB
    hostPeakMiB = $hostPeak / 1MB
    runnerCpuMs = ($runner.TotalProcessorTime - $runnerStart).TotalMilliseconds
    hostCpuMs = ($server.TotalProcessorTime - $hostStart).TotalMilliseconds
}
if ($Tree) {
    $result.treePeakMiB = $treePeak / 1MB
    $result.children = $children.Count
    $result.treeCpuMs = $result.runnerCpuMs + $result.hostCpuMs
    foreach ($child in $children.Values) {
        $result.treeCpuMs += $child.TotalProcessorTime.TotalMilliseconds
    }
}
$result | ConvertTo-Json -Compress
