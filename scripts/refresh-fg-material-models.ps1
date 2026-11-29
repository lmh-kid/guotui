<#
.SYNOPSIS
  刷新「材质 -> 该材质可用型号」精确快照（src/data/fg-material-models.json）

.DESCRIPTION
  两步拼装，全部来自方果权威数据：
    1) OpenAPI  GET  /fgapp/openapi/basic/materialColors/v1?factoryId=<FactoryTenantId>
       取每个材质的 id / factoryMaterialId，以及颜色 id / factoryColorId
    2) fgapp   POST /fgapp/warehouse/shop/encode/combobox/modelsV3
       按 factoryMaterialId + factoryColorId 取该材质该颜色下启用的型号

  重要：modelsV3 只按 factoryMaterialId 过滤，materialId / materialCode 传什么值都不生效。
        所以材质必须走 OpenAPI 拿到的 factoryMaterialId，不能拿 materialId 去猜。

  方果后台新增材质 / 给材质加型号后，重新跑一次本脚本并重新部署即可。

.EXAMPLE
  .\scripts\refresh-fg-material-models.ps1 -Token 566aa14c08a9445abad20636004b2445

.EXAMPLE
  .\scripts\refresh-fg-material-models.ps1 -Token <fgapp token> -ApiKey <openapi key> -OutFile D:\tmp\m.json
#>
param(
  [Parameter(Mandatory = $true)][string]$Token,
  [string]$ApiKey,
  [int]$FactoryTenantId = 3012383,
  [int]$TenantId = 5249955,
  [string]$OutFile = "src/data/fg-material-models.json"
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

function Get-ApiKeyFromEnv {
  $envPath = Join-Path $PSScriptRoot "..\.env.local"
  if (-not (Test-Path $envPath)) { throw "缺少 -ApiKey，且未找到 .env.local" }
  $map = @{}
  Get-Content $envPath -Encoding UTF8 | ForEach-Object {
    if ($_ -match "^\s*([A-Za-z0-9_]+)\s*=\s*(.+)$") { $map[$Matches[1]] = $Matches[2].Trim().Trim('"') }
  }
  $sbUrl = $map["COZE_SUPABASE_URL"]; $sbKey = $map["COZE_SUPABASE_SERVICE_ROLE_KEY"]
  if (-not $sbUrl -or -not $sbKey) { throw "缺少 -ApiKey，且 .env.local 中没有 Supabase 配置" }
  $rh = @{ apikey = $sbKey; Authorization = "Bearer $sbKey" }
  $cfg = Invoke-RestMethod -Uri "$sbUrl/rest/v1/system_configs?key=eq.fangguo_api_key&select=value" -Headers $rh -Method Get -TimeoutSec 30
  if (-not $cfg -or -not $cfg[0].value) { throw "system_configs 中没有 fangguo_api_key" }
  return $cfg[0].value
}

if (-not $ApiKey) { $ApiKey = Get-ApiKeyFromEnv }

# ---------- 1. 材质 + 颜色 + factoryMaterialId ----------
Write-Host "[1/2] 拉取材质列表..." -ForegroundColor Cyan
$oh = @{ Authorization = "Bearer $ApiKey"; accept = "application/json" }
$url = "https://open.fangguo.com/fgapp/openapi/basic/materialColors/v1?factoryId=$FactoryTenantId"
$resp = Invoke-WebRequest -Uri $url -Headers $oh -UseBasicParsing -TimeoutSec 60
$mats = @(([System.Text.Encoding]::UTF8.GetString($resp.RawContentStream.ToArray()) | ConvertFrom-Json).data)
if ($mats.Count -eq 0) { throw "材质列表为空，检查 factoryId / ApiKey" }
Write-Host ("      材质 " + $mats.Count + " 条")

$combos = 0
foreach ($m in $mats) {
  if (-not $m.factoryMaterialId) { throw ("材质缺少 factoryMaterialId：" + $m.materialCode) }
  foreach ($c in @($m.colors)) { if (-not $c.factoryColorId) { throw ("颜色缺少 factoryColorId：" + $m.materialCode + "/" + $c.colorCode) } ; $combos++ }
}
Write-Host ("      材质-颜色组合 " + $combos + " 个")

# ---------- 2. 逐材质拉型号 ----------
Write-Host "[2/2] 拉取材质型号..." -ForegroundColor Cyan
$fh = @{
  "accept"            = "application/json, text/plain, */*"
  "authorization"     = "Bearer $Token"
  "content-type"      = "application/json"
  "tenant-id"         = [string]$TenantId
  "fg-release"        = "stable"
  "from-client"       = "0"
  "origin"            = "https://fangguo.com"
  "referer"           = "https://fangguo.com/business/order"
  "x-timezone-offset" = "Asia/Shanghai"
  "user-agent"        = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0"
}

$map = [ordered]@{}
$fail = New-Object System.Collections.ArrayList
$i = 0
foreach ($m in $mats) {
  $i++
  $codes = New-Object System.Collections.Generic.List[string]
  $seen = New-Object System.Collections.Generic.HashSet[string]
  $ok = $false
  foreach ($c in @($m.colors)) {
    $body = '{"factoryTenantId":' + $FactoryTenantId + ',"materialCode":"","materialId":' + $m.id +
    ',"factoryMaterialId":' + $m.factoryMaterialId + ',"colorCode":"","colorId":' + $c.id +
    ',"factoryColorId":' + $c.factoryColorId + ',"pageNo":1,"modelCode":"","pageSize":300,"shopTenantId":""}'
    try {
      $rr = Invoke-WebRequest -Uri "https://fangguo.com/fgapp/warehouse/shop/encode/combobox/modelsV3" -Method Post -Headers $fh -Body ([System.Text.Encoding]::UTF8.GetBytes($body)) -UseBasicParsing -TimeoutSec 30
      $o = [System.Text.Encoding]::UTF8.GetString($rr.RawContentStream.ToArray()) | ConvertFrom-Json
      if ($o.code -eq 0) {
        $ok = $true
        foreach ($mm in @($o.data.models.list)) {
          if ($mm.code -and $seen.Add([string]$mm.code)) { $codes.Add([string]$mm.code) }
        }
      }
      elseif ($o.msg -match "缺少商家或工厂id|登录|token|401|403") {
        throw ("鉴权失效，请换新 token：" + $o.msg)
      }
    }
    catch {
      if ($_.Exception.Message -match "鉴权失效") { throw }
    }
  }
  if ($ok) {
    $sorted = $codes | Sort-Object @{ Expression = { if ($_ -match '^(\d+)') { [int]$Matches[1] } else { 0 } } }, @{ Expression = { $_ } }
    $map[[string]$m.materialCode] = @($sorted)
  }
  else { [void]$fail.Add($m.materialCode) }
  if ($i % 30 -eq 0) { Write-Host ("      " + $i + "/" + $mats.Count) }
}

$json = (ConvertTo-Json -InputObject $map -Depth 4) -replace "`r`n", "`n"
$target = if ([System.IO.Path]::IsPathRooted($OutFile)) { $OutFile } else { Join-Path (Join-Path $PSScriptRoot "..") $OutFile }
$target = [System.IO.Path]::GetFullPath($target)
[System.IO.File]::WriteAllText($target, $json + "`n", (New-Object System.Text.UTF8Encoding($false)))

Write-Host ""
Write-Host ("已写入 " + $target) -ForegroundColor Green
Write-Host ("材质 " + $map.Count + " 个，失败 " + $fail.Count + " 个")
if ($fail.Count -gt 0) { Write-Host ("失败材质：" + ($fail -join "、")) -ForegroundColor Yellow }
