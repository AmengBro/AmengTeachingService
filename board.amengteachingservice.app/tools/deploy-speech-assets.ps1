# 把语音识别资产从项目源目录（stt/）部署到运行目录（target/<profile>）。
#
# 为什么需要它：
#   模型和运行库体量大（约 380 MB），不适合塞进版本库，也不适合靠 tauri 的
#   bundle.resources 打进 MSI（本项目的模型是**可选的安装模块**，见对接文档）。
#   所以「源」放在项目根 `stt/`，「运行副本」放在 exe 同级。
#   任何一次 `cargo clean` / 删 target / 换构建 profile，运行副本就没了——
#   这个脚本负责一键还原，不用重新下载几百 MB。
#
# 源目录 stt/ 已进 .gitignore（体积原因），但它是**唯一的真相来源**：
#   只要 stt/ 在，随时能还原；stt/ 丢了就得按文档重新下载。
#
# 用法：
#   pwsh -File tools/deploy-speech-assets.ps1                 # 默认 release
#   pwsh -File tools/deploy-speech-assets.ps1 -Profile debug
#   pwsh -File tools/deploy-speech-assets.ps1 -CheckOnly      # 只检查不复制
#
# 退出码 0 = 全部就位。

[CmdletBinding()]
param(
    [ValidateSet('release', 'debug')]
    [string]$Profile = 'release',
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot          # 项目根
$stt = Join-Path $root 'stt'
$dst = Join-Path $root "src-tauri\target\$Profile"

# 资产清单：源路径 → 目标路径（相对运行目录）。
# 目标布局必须与 src-tauri/src/speech.rs 里的常量一致：
#   LIB_SUBDIR            = vosk-win64-0.3.45
#   SHERPA_LIB_SUBDIR     = sherpa-onnx-win-x64
#   MODELS_SUBDIR         = models
#   DEFAULT_MODEL         = vosk-model-small-cn-0.22
#   SENSEVOICE_SUBDIR     = sense-voice
# 改常量就要同步改这里，否则程序找不到模型。
$svModel = Join-Path $stt 'sherpa\sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17'

$assets = @(
    @{ Name = 'Vosk 运行库';    From = (Join-Path $stt 'vosk-win64-0.3.45');  To = 'vosk-win64-0.3.45';               Dlls = @('libvosk.dll','libgcc_s_seh-1.dll','libstdc++-6.dll','libwinpthread-1.dll') }
    @{ Name = 'sherpa 运行库';  From = (Join-Path $stt 'sherpa\win-x64-lib'); To = 'sherpa-onnx-win-x64';             Dlls = @('sherpa-onnx-c-api.dll','onnxruntime.dll','onnxruntime_providers_shared.dll','sherpa-onnx-cxx-api.dll') }
    @{ Name = 'Vosk 模型';      From = (Join-Path $stt 'model\vosk-model-small-cn-0.22'); To = 'models\vosk-model-small-cn-0.22'; Dlls = $null }
    @{ Name = 'SenseVoice 模型'; From = $svModel;                             To = 'models\sense-voice';              Dlls = @('model.int8.onnx','tokens.txt') }
    @{ Name = 'GTCRN 降噪';     From = (Join-Path $stt 'sherpa\gtcrn_simple.onnx'); To = 'gtcrn_simple.onnx';         Dlls = $null }
)

if (-not (Test-Path $stt)) {
    Write-Host "❌ 源目录不存在：$stt" -ForegroundColor Red
    Write-Host "   请先按 docs/语音识别-对接文档-定稿.md 第〇/二节重新下载资产。" -ForegroundColor Yellow
    exit 1
}

Write-Host "源  : $stt"
Write-Host "目标: $dst"
Write-Host "模式: $(if ($CheckOnly) { '仅检查' } else { '复制' })"
Write-Host ''

# 关键约束：sherpa 运行库必须是 ≥ v1.13.8。
# v1.12.19 与代码里的结构体定义不匹配，会在建识别器时访问违例崩溃。
# 这里做一次粗校验（onnxruntime.dll 在 1.12.19 约 10.4MB、1.13.8 约 17MB），
# 至少拦住"误用旧版"这个最危险的错误。
$onnx = Join-Path $stt 'sherpa\win-x64-lib\onnxruntime.dll'
if (Test-Path $onnx) {
    $mb = (Get-Item $onnx).Length / 1MB
    if ($mb -lt 14) {
        Write-Host ("⚠️  sherpa 运行库疑似旧版（onnxruntime.dll 仅 {0:N1} MB，v1.13.8 约 17 MB）。" -f $mb) -ForegroundColor Yellow
        Write-Host '    v1.12.19 会因结构体错位导致访问违例崩溃，请勿使用。' -ForegroundColor Yellow
        Write-Host '    核对办法：python tools/ffi_layout_check.py <该版本 c-api.h 路径>' -ForegroundColor Yellow
        Write-Host ''
    }
}

$fail = 0
foreach ($a in $assets) {
    if (-not (Test-Path $a.From)) {
        Write-Host ("❌ {0,-16} 源缺失：{1}" -f $a.Name, $a.From) -ForegroundColor Red
        $fail++
        continue
    }

    $toPath = Join-Path $dst $a.To
    $isDir = (Get-Item $a.From).PSIsContainer

    if (-not $CheckOnly) {
        if (Test-Path $toPath) { Remove-Item -Recurse -Force $toPath }
        $parent = Split-Path $toPath -Parent
        if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }

        if ($isDir) {
            New-Item -ItemType Directory -Force -Path $toPath | Out-Null
            if ($a.Dlls) {
                # 只拷必需文件：安装包里不需要头文件、lib、示例 exe，省体积
                foreach ($f in $a.Dlls) {
                    $src = Join-Path $a.From $f
                    if (Test-Path $src) { Copy-Item -Force $src (Join-Path $toPath $f) }
                    else { Write-Host ("   ⚠️ 缺少 {0}" -f $f) -ForegroundColor Yellow }
                }
            } else {
                Copy-Item -Recurse -Force (Join-Path $a.From '*') $toPath
            }
        } else {
            Copy-Item -Force $a.From $toPath
        }
    }

    # 校验目标确实存在
    if (Test-Path $toPath) {
        $sz = if ($isDir) { (Get-ChildItem -Recurse -File $toPath | Measure-Object Length -Sum).Sum } else { (Get-Item $toPath).Length }
        Write-Host ("✅ {0,-16} {1,8:N1} MB  →  {2}" -f $a.Name, ($sz / 1MB), $a.To) -ForegroundColor Green
    } else {
        Write-Host ("❌ {0,-16} 目标不存在" -f $a.Name) -ForegroundColor Red
        $fail++
    }
}

Write-Host ''
if ($fail -gt 0) {
    Write-Host "有 $fail 项未就位。" -ForegroundColor Red
    exit 1
}
Write-Host '全部就位。' -ForegroundColor Green
exit 0
