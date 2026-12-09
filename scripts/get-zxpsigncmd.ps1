#Requires -Version 7
<#
.SYNOPSIS
    Fetches Adobe's ZXPSignCmd (4.1.3, Windows x64) and checks it is the build we sign with.

.DESCRIPTION
    Downloads ZXPSignCmd.exe from Adobe's Adobe-CEP/CEP-Resources repository at a pinned
    commit and refuses it unless its SHA256 matches. Prints the full path of the checked
    file. A file already at -OutFile with the right hash is kept.

    Used by CI (packaging with a throwaway certificate) and the Release workflow; run it by
    hand to put ZXPSignCmd in build/ for a local signing run (docs/DEVELOP.md, "Releasing").

.PARAMETER OutFile
    Where to put ZXPSignCmd.exe. Default: build/ZXPSignCmd.exe in this repository.
#>
[CmdletBinding()]
param(
    [string]$OutFile = (Join-Path (Split-Path -Parent $PSScriptRoot) 'build/ZXPSignCmd.exe')
)

$ErrorActionPreference = 'Stop'

# Adobe-CEP/CEP-Resources at 2026-02-20; ZXPSignCMD/4.1.3/x64 is the build releases up to
# 0.10.0 were signed with.
$Commit = 'ab5e4e3e53a42fad08e1225a22a991bb1ffe73f6'
$Url    = "https://raw.githubusercontent.com/Adobe-CEP/CEP-Resources/$Commit/ZXPSignCMD/4.1.3/x64/ZXPSignCmd.exe"
$Sha256 = 'ffc2223167225ce61d024eb463fc5ad1a1be16133f99ef334a646f7311916c98'

function Get-Sha256([string]$Path) {
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

$OutFile = [System.IO.Path]::GetFullPath($OutFile)
if ((Test-Path -LiteralPath $OutFile) -and (Get-Sha256 $OutFile) -eq $Sha256) {
    Write-Output $OutFile
    return
}

$dir = Split-Path -Parent $OutFile
New-Item -ItemType Directory -Path $dir -Force | Out-Null
$tmp = "$OutFile.download"
Invoke-WebRequest -Uri $Url -OutFile $tmp -UseBasicParsing
$got = Get-Sha256 $tmp
if ($got -ne $Sha256) {
    Remove-Item -LiteralPath $tmp -Force
    throw "ZXPSignCmd from $Url has SHA256 $got, expected $Sha256. Not using it."
}
Move-Item -LiteralPath $tmp -Destination $OutFile -Force
Write-Output $OutFile
