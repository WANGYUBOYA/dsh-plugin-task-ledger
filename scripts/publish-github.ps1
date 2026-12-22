param(
  [string]$Owner = $env:GITHUB_ACCOUNT,
  [string]$Repo = 'dsh-plugin-task-ledger',
  [ValidateSet('public', 'private')][string]$Visibility = 'public',
  [string]$Token = $env:GITHUB_TOKEN,
  [string]$Proxy = $(if ($env:HTTPS_PROXY) { $env:HTTPS_PROXY } elseif ($env:HTTP_PROXY) { $env:HTTP_PROXY } else { '' }),
  [switch]$SkipTests
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root

# All API traffic goes through curl.exe: Windows PowerShell's Invoke-RestMethod
# (schannel) intermittently dies with "unexpected EOF or 0 bytes from the
# transport stream" on a proxied connection, while curl negotiates fine.
function Invoke-GhApi {
  param(
    [string]$Method = 'GET',
    [string]$Path,
    [string]$Body,
    [string]$Accept = 'application/vnd.github+json',
    [switch]$ReturnHeaders
  )
  $args = @('-sS', '--max-time', '40', '-X', $Method,
    '-H', "Authorization: Bearer $Token",
    '-H', 'User-Agent: dsh-plugin-task-ledger',
    '-H', "Accept: $Accept",
    '-D', "$env:TEMP\tl_gh_headers.txt",
    '-w', "`n%{http_code}", '-o', "$env:TEMP\tl_gh_body.json")
  if ($Proxy) { $args += @('-x', $Proxy) }
  if ($Body) {
    $args += @('-H', 'Content-Type: application/json', '-d', $Body)
  }
  $args += "https://api.github.com$Path"
  $out = & curl.exe @args
  if ($LASTEXITCODE -ne 0) { throw "curl failed for $Method $Path (exit $LASTEXITCODE)" }
  $lines = ($out | Out-String).Trim() -split "`r?`n"
  $status = [int]$lines[-1]
  $raw = ''
  if (Test-Path "$env:TEMP\tl_gh_body.json") { $raw = Get-Content "$env:TEMP\tl_gh_body.json" -Raw -ErrorAction SilentlyContinue }
  $parsed = $null
  if ($raw -and $raw.Trim()) { try { $parsed = $raw | ConvertFrom-Json } catch { $parsed = $null } }
  $headers = @{}
  if (Test-Path "$env:TEMP\tl_gh_headers.txt") {
    foreach ($line in Get-Content "$env:TEMP\tl_gh_headers.txt") {
      if ($line -match '^([A-Za-z0-9\-]+):\s*(.*)$') { $headers[$matches[1].ToLowerInvariant()] = $matches[2].Trim() }
    }
  }
  $result = [pscustomobject]@{ Status = $status; Body = $parsed; Raw = $raw; Headers = $headers }
  Remove-Item "$env:TEMP\tl_gh_body.json", "$env:TEMP\tl_gh_headers.txt" -ErrorAction SilentlyContinue
  return $result
}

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

  if (-not $Owner) {
    $me = Invoke-GhApi -Path '/user'
    if ($me.Status -ne 200) { throw "cannot determine GitHub owner (GET /user -> $($me.Status)): pass -Owner" }
    $Owner = $me.Body.login
  }

  $repoProbe = Invoke-GhApi -Path "/repos/$Owner/$Repo"
  switch ($repoProbe.Status) {
    200 { Write-Output "repo exists: https://github.com/$Owner/$Repo" }
    404 {
      $payload = @{ name = $Repo; private = ($Visibility -eq 'private'); has_issues = $true; description = 'DeepSeek Harness global task ledger plugin' } | ConvertTo-Json -Compress
      $created = Invoke-GhApi -Method POST -Path '/user/repos' -Body $payload
      if ($created.Status -eq 201) {
        Write-Output "repo created: $($created.Body.html_url)"
      } elseif ($created.Status -eq 403 -or $created.Status -eq 422) {
        $accepted = $created.Headers['x-accepted-github-permissions']
        Write-Output "cannot create $Owner/$Repo (HTTP $($created.Status)): $($created.Body.message)"
        if ($accepted) { Write-Output "accepted permissions: $accepted" }
        Write-Output ''
        Write-Output 'A fine-grained PAT cannot create repositories. Pick one:'
        Write-Output "  A) classic PAT with the repo scope: https://github.com/settings/tokens/new?scopes=repo&description=dsh-plugin-task-ledger"
        Write-Output "     `$env:GITHUB_TOKEN='ghp_...'; pwsh -File scripts/publish-github.ps1 -Owner $Owner -Repo $Repo"
        Write-Output "  B) create the empty repo by hand: https://github.com/new?name=$Repo&visibility=$Visibility"
        Write-Output '     then edit the fine-grained token, add this repo, and grant Contents: write + Metadata: read,'
        Write-Output '     then rerun the same command.'
        throw 'repo creation not permitted by this token'
      } else {
        throw "unexpected status creating repo: $($created.Status) $($created.Raw)"
      }
    }
    default { throw "cannot read /repos/$Owner/$Repo (HTTP $($repoProbe.Status)): $($repoProbe.Raw)" }
  }

  $remote = "https://github.com/$Owner/$Repo.git"
  $configured = (& git remote get-url origin 2>$null)
  if ($LASTEXITCODE -ne 0) { git remote add origin $remote } elseif ($configured -ne $remote) { git remote set-url origin $remote }

  if ($Proxy) { git config --local http.proxy $Proxy }
  $authUrl = "https://x-access-token:$Token@github.com/$Owner/$Repo.git"
  git push $authUrl HEAD:main --tags
  if ($LASTEXITCODE -ne 0) { throw 'git push failed' }

  $localSha = (& git rev-parse HEAD).Trim()
  $lsRemote = (& git ls-remote $remote 'refs/heads/main')
  $remoteSha = ''
  if ($lsRemote) { $remoteSha = (($lsRemote -split '\s+')[0]) }
  if ($remoteSha -ne $localSha) { throw "remote main SHA $remoteSha != local $localSha" }

  $tags = (& git ls-remote --tags $remote)
  $tagCount = @($tags | Where-Object { $_ -match 'refs/tags/' }).Count
  Write-Output "published: https://github.com/$Owner/$Repo/commit/$localSha"
  Write-Output "tags on remote: $tagCount"
  Write-Output "install: plugin_manager install_bundle git+$remote"
} finally {
  Pop-Location
}