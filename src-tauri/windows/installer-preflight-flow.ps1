. "$PSScriptRoot/installer-process-model.ps1"

function Get-InstalledCaptureHolders {
    param([string]$Root, $Capture)
    if ($Capture.Table -isnot [hashtable] -or $null -eq $Capture.Holders) {
        throw 'Install-holder discovery is unavailable.'
    }
    $holders = @{}
    foreach ($record in $Capture.Table.Values) {
        if (-not $record.Process.HasExited -and (Test-InstalledBinaryImage $Root $record.Image)) {
            $holders["$($record.Pid)/$($record.Created)"] = $record
        }
    }
    foreach ($holder in $Capture.Holders) {
        if ($null -eq $holder) { throw 'Install-holder discovery is incomplete.' }
        if (-not $holder.Process.HasExited) { $holders["$($holder.Pid)/$($holder.Created)"] = $holder }
    }
    return @($holders.Values | Sort-Object Pid, Created)
}

function Format-InstallHolder {
    param($Holder)
    return "$($Holder.Image) (PID $($Holder.Pid))"
}

function New-BusyHolderError {
    param([string]$Message)
    $failure = [InvalidOperationException]::new($Message)
    $failure.Data['BusyHolder'] = $true
    return $failure
}

# Unattended installs have nobody to press Retry: wait on the named holders once, then a fresh capture decides.
function Invoke-InstallerPreflightAttempts {
    param([string]$InstallRoot, [hashtable]$Ports, [switch]$RetryBusy, [int]$GracefulMilliseconds = 10000, [int]$ReleaseMilliseconds = 60000)
    try {
        return Invoke-InstallerPreflight -InstallRoot $InstallRoot -Ports $Ports -GracefulMilliseconds $GracefulMilliseconds
    } catch {
        if (-not $RetryBusy -or $true -ne $_.Exception.Data['BusyHolder']) { throw }
        return Invoke-InstallerPreflight -InstallRoot $InstallRoot -Ports $Ports -GracefulMilliseconds $ReleaseMilliseconds
    }
}

function Invoke-InstallerPreflight {
    param([string]$InstallRoot, [hashtable]$Ports, [int]$GracefulMilliseconds = 10000, [int]$ExitMilliseconds = 15000)
    $root = (Get-InstalledImagePath ([IO.Path]::GetFullPath($InstallRoot))).TrimEnd('\')
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $deadline = $GracefulMilliseconds + $ExitMilliseconds
    $sleep = if ($Ports.ContainsKey('Sleep') -and $null -ne $Ports.Sleep) { $Ports.Sleep } else { { param($ms) Start-Sleep -Milliseconds $ms } }
    while ($true) {
        try {
            $capture = & $Ports.Capture $root
        } catch {
            $isTransient = $null -ne $_.Exception -and $null -ne $_.Exception.Data -and $true -eq $_.Exception.Data['TransientUnpinnableHolder']
            $remaining = $GracefulMilliseconds - [int]$clock.ElapsedMilliseconds
            if ($isTransient -and $remaining -gt 0) {
                & $sleep ([Math]::Min(250, $remaining))
                continue
            }
            if ($isTransient) { $_.Exception.Data['BusyHolder'] = $true }
            throw
        }
        try {
            $holders = @(Get-InstalledCaptureHolders $root $capture)
            if ($holders.Count -eq 0) { return $true }
            $foreign = @($holders | Where-Object { -not (Test-DomiosInstalledImage $root $_.Image) })
            if ($foreign.Count -ne 0) {
                $remaining = $GracefulMilliseconds - [int]$clock.ElapsedMilliseconds
                if ($remaining -gt 0) {
                    # Only the next capture proves release; a holder may close the file without exiting.
                    foreach ($record in $foreign) {
                        $null = & $Ports.Wait $record ([Math]::Max(0, $GracefulMilliseconds - [int]$clock.ElapsedMilliseconds))
                    }
                    continue
                }
                throw (New-BusyHolderError "Close the install-file holders and choose Retry: $(($foreign | ForEach-Object { Format-InstallHolder $_ }) -join ', ').")
            }
            if ($clock.ElapsedMilliseconds -ge $deadline) {
                throw (New-BusyHolderError "Install-file holder exit deadline: $(($holders | ForEach-Object { Format-InstallHolder $_ }) -join ', ').")
            }
            foreach ($record in $holders) {
                $remaining = [Math]::Max(0, $GracefulMilliseconds - [int]$clock.ElapsedMilliseconds)
                $null = & $Ports.Wait $record $remaining
            }
            foreach ($record in $holders) { & $Ports.Terminate $record }
            foreach ($record in $holders) {
                $remaining = [Math]::Max(0, $deadline - [int]$clock.ElapsedMilliseconds)
                if (-not (& $Ports.Wait $record $remaining)) {
                    throw (New-BusyHolderError "Install-file holder exit deadline: $(Format-InstallHolder $record).")
                }
            }
        } finally { & $Ports.Dispose $capture }
    }
}
