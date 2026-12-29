param(
  [string]$Version,
  [ValidateSet('build', 'prerelease', 'stable')][string]$Channel = 'build',
  [string]$GitRef = $env:GITHUB_REF
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$repo = Split-Path -Parent $PSScriptRoot

# 构建和两条手动工作流共用版本校验，避免安装器、运行时和源码使用不同版本。
# build 只生成本地产物；候选来源与正式标签限制在手动发布入口执行。
$baseVersion = (Get-Content -Raw -LiteralPath (Join-Path $repo 'package.json') | ConvertFrom-Json).version
$tauriVersion = (Get-Content -Raw -LiteralPath (Join-Path $repo 'src-tauri\tauri.conf.json') | ConvertFrom-Json).version
$cargo = Get-Content -Raw -LiteralPath (Join-Path $repo 'src-tauri\Cargo.toml')
$package = [regex]::Match($cargo, '(?ms)^\[package\][ \t]*\r?\n(.*?)(?=^\[|\z)').Groups[1].Value
$cargoVersion = [regex]::Match($package, '(?m)^version\s*=\s*"([^"]+)"').Groups[1].Value
if ($baseVersion -notmatch '^\d+\.\d+\.\d+$' -or $baseVersion -ne $tauriVersion -or $baseVersion -ne $cargoVersion) {
  throw 'package.json、Cargo.toml 和 tauri.conf.json 的稳定版本必须一致。'
}
if (-not $Version) {
  if ($Channel -ne 'build') { throw '手动发布必须提供版本。' }
  $Version = $baseVersion
}
$candidatePattern = '^' + [regex]::Escape($baseVersion) + '-rc\.[1-9]\d*$'
# Beta 仅供本地构建，允许用下一个正式版本号，源码版本和 GitHub 发布入口保持独立。
$beta = $Version -cmatch '^((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))-beta\.([1-9][0-9]*)$'
if ($beta) {
  $core = $Matches[1]
  if ($Channel -ne 'build' -or $env:GITHUB_ACTIONS -eq 'true') { throw 'Beta 仅允许本地构建并直接上传工具商店。' }
  if ([Version]$core -le [Version]$baseVersion -or ($core.Split('.') | Where-Object { [int]$_ -gt 65535 }) -or [uint64]$Matches[2] -eq 0) { throw 'Beta 须使用更高的 Windows 版本号。' }
  return [pscustomobject]@{ Version = $Version; FileVersion = "$core.0"; ReleaseChannel = 'beta' }
}
if ($Version -ne $baseVersion -and $Version -notmatch $candidatePattern) {
  throw "版本必须是 $baseVersion、$baseVersion-rc.N 或后续版本 X.Y.Z-beta.N（N 为正整数）。"
}
if ($Channel -eq 'prerelease') {
  if ($GitRef -ne 'refs/heads/master') { throw '候选构建只能从 master 手动运行。' }
  if ($Version -notmatch $candidatePattern) { throw '候选构建必须使用 rc.N 版本。' }
}
if ($Channel -eq 'stable') {
  if ($Version -ne $baseVersion) { throw '正式发布版本必须与源码稳定版本一致。' }
  if ($GitRef -ne "refs/tags/v$Version") { throw "正式发布必须从 refs/tags/v$Version 手动运行。" }
  $headRevision = & git -C $repo rev-parse HEAD
  if ($LASTEXITCODE -ne 0) { throw '无法读取源码提交。' }
  $tagRevision = & git -C $repo rev-parse --verify --quiet "$GitRef^{commit}"
  if ($LASTEXITCODE -ne 0 -or $tagRevision -ne $headRevision) { throw '正式标签不存在或没有指向当前源码提交。' }
}
[pscustomobject]@{ Version = $Version; FileVersion = "$baseVersion.0"; ReleaseChannel = $(if ($Version -eq $baseVersion) { 'stable' } else { 'prerelease' }) }
