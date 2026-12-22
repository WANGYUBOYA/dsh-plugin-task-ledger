param(
  [string]$Owner = $env:GITHUB_ACCOUNT,
  [string]$Repo = 'dsh-plugin-task-ledger',
  [ValidateSet('public', 'private')][string]$Visibility = 'public',
  [string]$Token = $env:GITHUB_TOKEN,
  [switch]$SkipTests
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  if (-not (Test-Path '.git')) { throw "not a git repository: $root" }
  if (-not $SkipTests) { npm test; if ($LASTEXITCODE -ne 0) { throw 'npm test failed' } }

  if (-not $Token) {
    $gh = Get-Command gh -ErrorAction SilentlyContinue
    if ($gh) {
      try { $Token = (& gh auth token 2>$null).Trim() } catch { $Token = $null }
      if (-not $Owner) {
        try { $Owner = (& gh api user --jq .login 2>$null).Trim() } catch { $Owner = $null }
      }
    }
  }
  if (-not $Token) { throw 'no GitHub token: set GITHUB_TOKEN or run gh auth login' }
  if (-not $Owner) { $Owner = (Invoke-RestMethod -Uri 'https://api.github.com/user' -Headers @{ Authorization = "Bearer $Token"; 'User-Agent' = 'dsh-plugin-task-ledger' }).login }
  if (-not $Owner) { throw 'cannot determine GitHub owner: pass -Owner' }

  $headers = @{ Authorization = "Bearer $Token"; 'User-Agent' = 'dsh-plugin-task-ledger'; Accept = 'application/vnd.github+json' }
  $repoApi = "https://api.github.com/repos/$Owner/$Repo"
  $exists = $true
  try { Invoke-RestMethod -Uri $repoApi -Headers $headers | Out-Null }
  catch {
    if ($_.Exception.Response.StatusCode.value__ -eq 404) { $exists = $false } else { throw }
  }

  if (-not $exists) {
    $body = @{ name = $Repo; private = ($Visibility -eq 'private'); has_issues = $true }
    $created = Invoke-RestMethod -Method Post -Uri 'https://api.github.com/user/repos' -Headers $headers -Body ($body | ConvertTo-Json) -ContentType 'application/json'
    Write-Output "repo created: $($created.html_url)"
  } else {
    Write-Output "repo exists: https://github.com/$Owner/$Repo"
  }

  $remote = "https://github.com/$Owner/$Repo.git"
  $configured = (& git remote get-url origin 2>$null)
  if ($LASTEXITCODE -ne 0) { git remote add origin $remote } elseif ($configured -ne $remote) { git remote set-url origin $remote }

  $authUrl = "https://x-access-token:$Token@github.com/$Owner/$Repo.git"
  git push $authUrl HEAD:main --tags
  if ($LASTEXITCODE -ne 0) { throw 'git push failed' }

  $localSha = (& git rev-parse HEAD).Trim()
  $remoteSha = (& git ls-remote $remote 'refs/heads/main' | ForEach-Object { ($_ -split '\s+')[0] })
  if ($remoteSha -ne $localSha) { throw "remote main SHA $remoteSha != local $localSha" }
  Write-Output "published: https://github.com/$Owner/$Repo/commit/$localSha"
} finally {
  Pop-Location
}
