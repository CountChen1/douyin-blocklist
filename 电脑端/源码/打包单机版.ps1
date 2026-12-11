# 把 public/ 里的前端打包成一个离线单文件 HTML（单机版）
# 改完 public 下的 index.html / app.js / style.css / local-api.js 之后跑一次这个脚本即可
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$pub = Join-Path $root 'public'

$idx = Get-Content (Join-Path $pub 'index.html') -Raw -Encoding UTF8
$css = Get-Content (Join-Path $pub 'style.css') -Raw -Encoding UTF8
$loc = Get-Content (Join-Path $pub 'local-api.js') -Raw -Encoding UTF8
$app = Get-Content (Join-Path $pub 'app.js') -Raw -Encoding UTF8

$out = $idx.Replace('<link rel="stylesheet" href="style.css" />', "<style>`n$css`n</style>")
$out = $out.Replace('<script src="app.js"></script>', "<script>`n$loc`n</script>`n<script>`n$app`n</script>")

if ($out -match 'href="style\.css"|src="app\.js"') {
    throw '还有没内联的外链，检查 index.html 里的引用写法是否变了'
}

$dest = Join-Path $root '抖音避雷列表-单机版.html'
[IO.File]::WriteAllText($dest, $out, (New-Object System.Text.UTF8Encoding($false)))
Write-Host ("已生成 " + $dest + "（" + [math]::Round((Get-Item $dest).Length / 1KB, 1) + " KB）")