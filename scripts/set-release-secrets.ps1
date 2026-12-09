#Requires -Version 7
<#
.SYNOPSIS
    Puts the ZXP certificate and its password into the `release` environment on GitHub,
    for the Release workflow (.github/workflows/release.yml).

.DESCRIPTION
    Run it under 1Password so the password is never typed or shown:

        op-sa op run --env-file scripts/release.env -- pwsh -NoProfile -File scripts/set-release-secrets.ps1

    (`op run` instead of `op-sa op run` on a machine without the service account.)
    Reads CHROMA_ZXP_CERT (path to the .p12) and CHROMA_ZXP_CERT_PASSWORD, and stores them
    as the environment secrets ZXP_CERT_P12_BASE64 and ZXP_CERT_PASSWORD with gh, signed in
    as a repository admin. Run it again to replace them (a new certificate, a new password).

    When the environment doesn't exist yet it is created first: runs from main only, and
    whoever runs this script must approve each run. An existing environment's settings are
    left as they are. docs/DEVELOP.md, "The release environment".
#>
[CmdletBinding()]
param(
    [string]$Repo = 'jameslashmar/chroma-ae-mcp',
    [string]$Environment = 'release'
)

$ErrorActionPreference = 'Stop'

$cert = $env:CHROMA_ZXP_CERT
if ([string]::IsNullOrWhiteSpace($cert) -or -not (Test-Path -LiteralPath $cert)) {
    throw "CHROMA_ZXP_CERT must name the .p12 certificate (it is '$cert'). Run this under op run with scripts/release.env."
}
if ([string]::IsNullOrWhiteSpace($env:CHROMA_ZXP_CERT_PASSWORD)) {
    throw 'CHROMA_ZXP_CERT_PASSWORD is empty. Run this under op run with scripts/release.env.'
}

# The environment: created once, with its protections, before any secret goes in.
gh api "repos/$Repo/environments/$Environment" --silent 2>$null
if ($LASTEXITCODE -ne 0) {
    $me = gh api user --jq .id
    if ($LASTEXITCODE -ne 0) { throw 'gh is not signed in.' }
    $body = @{
        reviewers                = @(@{ type = 'User'; id = [long]$me })
        prevent_self_review      = $false
        deployment_branch_policy = @{ protected_branches = $false; custom_branch_policies = $true }
    } | ConvertTo-Json -Depth 4
    $body | gh api -X PUT "repos/$Repo/environments/$Environment" --input - --silent
    if ($LASTEXITCODE -ne 0) { throw "Could not create the '$Environment' environment." }
    '{"name":"main","type":"branch"}' | gh api -X POST "repos/$Repo/environments/$Environment/deployment-branch-policies" --input - --silent
    if ($LASTEXITCODE -ne 0) { throw "Could not limit '$Environment' to main." }
    Write-Host "Created the '$Environment' environment: main only, you approve each run."
}

[Convert]::ToBase64String([System.IO.File]::ReadAllBytes($cert)) | gh secret set ZXP_CERT_P12_BASE64 --repo $Repo --env $Environment
if ($LASTEXITCODE -ne 0) { throw 'Could not store ZXP_CERT_P12_BASE64.' }
$env:CHROMA_ZXP_CERT_PASSWORD | gh secret set ZXP_CERT_PASSWORD --repo $Repo --env $Environment
if ($LASTEXITCODE -ne 0) { throw 'Could not store ZXP_CERT_PASSWORD.' }

gh secret list --repo $Repo --env $Environment
