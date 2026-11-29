<#
.SYNOPSIS
  刷新方果「型号库」快照 -> src/data/fg-model-library.json

.DESCRIPTION
  方果网页后台（fgapp）的型号库接口：
    POST https://fangguo.com/fgapp/warehouse/shop/encode/combobox/models
    body { factoryTenantId, pageNo:1, modelCode:"", pageSize:3000, shopTenantId:"" }

  该接口不在 OpenAPI 体系内，用的是「商家后台登录态 token」而不是 API KEY，
  token 会过期。刷新步骤：
    1. 浏览器登录 https://fangguo.com ，F12 -> Network
    2. 随便点开订单页的「材质/型号」下拉，找 combobox/models 请求
    3. 复制 Request Headers 里的 authorization（Bearer 后面那串）
    4. 执行：.\scripts\refresh-fg-model-library.ps1 -Token <token>

  型号库快照的用途见 src/lib/fg-model-library.ts：型号下拉兜底，
  解决「型号库里有、但该材质从未下过单所以聚合不到」的型号缺失问题。

.EXAMPLE
  .\scripts\refresh-fg-model-library.ps1 -Token 566aa14c08a9445abad20636004b2445
#>
param(
  [Parameter(Mandatory = $true)][string]$Token,
  [string]$FactoryTenantId = "3012383",
  [string]$TenantId = "5249955",
  [string]$OutFile = "src/data/fg-model-library.json"
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
if (-not [System.IO.Path]::IsPathRooted($OutFile)) {
  $OutFile = Join-Path $root $OutFile
}

$headers = @{
  "accept"            = "application/json, text/plain, */*"
  "authorization"     = "Bearer $Token"
  "content-type"      = "application/json"
  "tenant-id"         = $TenantId
  "fg-release"        = "stable"
  "from-client"       = "0"
  "origin"            = "https://fangguo.com"
  "referer"           = "https://fangguo.com/business/order"
  "x-timezone-offset" = "Asia/Shanghai"
  "user-agent"        = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"
}

$body = '{"factoryTenantId":' + $FactoryTenantId + ',"pageNo":1,"modelCode":"","pageSize":3000,"shopTenantId":""}'

Write-Host "请求方果型号库 (factoryTenantId=$FactoryTenantId) ..."
$resp = Invoke-WebRequest -Uri "https://fangguo.com/fgapp/warehouse/shop/encode/combobox/models" `
  -Method Post -Headers $headers -Body ([System.Text.Encoding]::UTF8.GetBytes($body)) `
  -UseBasicParsing -TimeoutSec 60

# 方果响应是 UTF-8，PowerShell 5.1 的 Invoke-RestMethod 会按 ISO-8859-1 解码导致中文乱码，这里手工解码
$text = [System.Text.Encoding]::UTF8.GetString($resp.RawContentStream.ToArray())
$obj = $text | ConvertFrom-Json

if ($obj.code -ne 0) {
  throw "方果返回失败：code=$($obj.code) msg=$($obj.msg)。token 可能已过期，请重新登录抓取 authorization。"
}

$list = @($obj.data)
if ($list.Count -eq 0) { throw "型号库返回为空，未写入文件。" }

# 优先用 factoryModelCode（方果标准写法，如 40X40），为空时回退 code
$codes = New-Object System.Collections.Generic.List[string]
$seen = New-Object System.Collections.Generic.HashSet[string]
foreach ($m in $list) {
  $v = if ($m.factoryModelCode) { [string]$m.factoryModelCode } elseif ($m.code) { [string]$m.code } else { "" }
  $v = $v.Trim()
  if ($v -and $seen.Add($v)) { $codes.Add($v) }
}

$sorted = $codes | Sort-Object @{ Expression = { if ($_ -match '^\d+') { [int]$Matches[0] } else { 0 } } }, @{ Expression = { $_ } }

$json = (ConvertTo-Json -InputObject @($sorted)) -replace "`r`n", "`n"
[System.IO.File]::WriteAllText($OutFile, $json + "`n", (New-Object System.Text.UTF8Encoding($false)))

Write-Host "已写入 $OutFile（$($sorted.Count) 条）"
Write-Host ("含 90X200: " + ($sorted -contains "90X200"))
