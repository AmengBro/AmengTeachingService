# sherpa-onnx 流式中文/中英双语模型资产调研

数据来源（全部实测，非推测）：
- GitHub Release API：`k2-fsa/sherpa-onnx` tag `asr-models`，共 **498 个资产**（经 `gh-proxy.com` 取回，200 OK，780,919 字节 JSON）
- HuggingFace 镜像 API：`hf-mirror.com/api/models/{repo}/tree/main?recursive=true`（逐文件精确 `size`）
- 关键文件用 `Range: bytes=0-0` 探测 `Content-Range` 交叉验证（hf-mirror 直接返回 206，可用）
- 官方文档：`k2-fsa.github.io/sherpa/onnx/pretrained_models/` 的 online-paraformer / online-transducer / online-ctc 页

1 MB = 1048576 字节。

---

## 0. 直接结论

**"约 70MB 的 streaming paraformer 中文模型"不存在。**

`sherpa-onnx` 生态里**流式 paraformer 一共只有 2 个**（官方文档 "Online paraformer models" 页面就只列这两个），压缩包分别是
**998.80 MB** 和 **999.14 MB**：

| 模型 | 压缩包字节数 | MB |
|---|---|---|
| `sherpa-onnx-streaming-paraformer-bilingual-zh-en` | 1,047,319,737 | 998.80 |
| `sherpa-onnx-streaming-paraformer-trilingual-zh-cantonese-en` | 1,047,671,211 | 999.14 |

**最小的流式 paraformer 就是 998.80 MB，没有更小的。** 差十几倍不是找错了资产，而是这个家族根本没有小模型。

### ⭐ 最可能的真相（已交叉验证）

**"约 70MB 的中文 paraformer 模型"确实存在，但它是【离线/非流式】的：**

`sherpa-onnx-paraformer-zh-small-2024-03-09.tar.bz2` = **77,920,048 字节 = 74.31 MB**

- 这是官方 `asr-models` release 里的资产，名字里**没有** `streaming`，属于 **Offline paraformer**。
- 内容极简：`model.int8.onnx`（INT8 量化）+ `tokens.txt`，**没有 encoder/decoder 之分**。
- 第三方 `tintitu/sherpa-paraformer-zh-small-2024-03-09` 把它重打包成 `sherpa-paraformer-zh-small-2024-03-09.zip` = **74,236,760 字节 = 70.80 MB**（**这个 "70.80 MB" 几乎就是用户说的 "约 70MB"**）。
- 该仓库 README 明确写：`模型类型：Offline Paraformer`、`语言：中文（zh）`、`量化：INT8`，并声明上游制品大小 `77,920,048` bytes —— 与 GitHub release API 实测值**完全一致**，可信。
- 另有 `TinyQ/sherpa-onnx-paraformer-zh-small` 直接镜像同一个 tar.bz2（77920048 字节）。

⚠️ **但它是离线整句识别，不能"边说边出字"。** 如果用户想要的是流式，这个模型不满足需求。

其他能凑出 "约 70MB" 的数字（都可实测复现）：
1. `decoder.int8.onnx` = **71,664,561 字节 = 68.34 MB** —— 流式 paraformer 双语版的**解码器单文件**。这个数最接近 "70MB"，但单独一个 decoder 无法工作。
2. `sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23.tar.bz2` = **74,004,050 字节 = 70.58 MB** —— 一个**完整可用的流式中文模型**，但它是 **zipformer**，不是 paraformer。
3. `encoder-epoch-20-avg-1-chunk-16-left-128.int8.onnx` = 70,104,213 字节 = 66.86 MB —— streaming-zipformer-multi-zh-hans 的 int8 编码器。

---

## 1. 流式 paraformer 完整清单（全生态，含 int8 与第三方镜像）

### 1.1 官方（GitHub asr-models release + HF `csukuangfj`）

#### A. `sherpa-onnx-streaming-paraformer-bilingual-zh-en`（中文 + 英文）
- 压缩包：**1,047,319,737 B = 998.80 MB**
- HF 仓库：`csukuangfj/sherpa-onnx-streaming-paraformer-bilingual-zh-en`
- 逐文件（HF tree API 精确值）：

| 文件 | 字节数 | MB |
|---|---|---|
| encoder.onnx (fp32) | 636,348,877 | 606.87 |
| decoder.onnx (fp32) | 228,464,044 | 217.88 |
| **encoder.int8.onnx** | **165,462,184** | **157.80** |
| **decoder.int8.onnx** | **71,664,561** | **68.34** |
| tokens.txt | 75,756 | 0.07 |
| test_wavs/*.wav (9 个) | ~2,183,000 | ~2.08 |

- **int8 编码器+解码器合计 = 237,126,745 B = 226.14 MB**（不含 test_wavs）

#### B. `sherpa-onnx-streaming-paraformer-trilingual-zh-cantonese-en`（中文 + 粤语 + 英文）
- 压缩包：**1,047,671,211 B = 999.14 MB**
- HF 仓库：`csukuangfj/sherpa-onnx-streaming-paraformer-trilingual-zh-cantonese-en`

| 文件 | 字节数 | MB |
|---|---|---|
| encoder.onnx (fp32) | 636,349,018 | 606.87 |
| decoder.onnx (fp32) | 228,663,089 | 218.07 |
| **encoder.int8.onnx** | **166,362,800** | **158.66** |
| **decoder.int8.onnx** | **72,062,549** | **68.72** |
| tokens.txt | 81,289 | 0.08 |
| am.mvn | 11,203 | 0.01 |

- **int8 编码器+解码器合计 = 238,425,349 B = 227.38 MB**

#### C. `csukuangfj/sherpa-onnx-streaming-paraformer-zh`（仅 HF，无 GitHub 归档）
- 另一份同权重仓库，文件与 A 完全相同：
  encoder.onnx 636,348,877 / decoder.onnx 228,464,044 / **encoder.int8.onnx 165,462,184** / **decoder.int8.onnx 71,664,561** / tokens.txt 75,756
- 仓库全量 = 1,104,233,054 B = 1053.08 MB

### 1.2 第三方镜像（体积更有参考价值的部分）

| 仓库 | 内容 | 字节数 | MB |
|---|---|---|---|
| `tintitu/sherpa-streaming-paraformer-zh-en-int8` | 打包成单个 zip（内含 encoder.int8 + decoder.int8 + tokens.txt，整理自上游 2024-03-10） | **218,765,957** | **208.63** |
| `ifreeking/sherpa-onnx-streaming-paraformer-bilingual-zh-en` | **只有 fp32**，无 int8：encoder.onnx 636,348,877 + decoder.onnx 228,464,044 + tokens.txt 75,756 | 864,888,677 | 824.83 |
| `csukuangfj/streaming-paraformer-zh` | FunASR 原始导出（非 sherpa 布局）：model.onnx 636,337,462 / model_quant.onnx 165,450,769 / decoder.onnx 228,464,044 / decoder_quant.onnx 71,664,561 / tokens.txt 34,846 | 1,102,030,485 | 1050.98 |
| `funasr/paraformer-zh-streaming` | 上游 PyTorch 原始权重 `model.pt`（非 onnx） | 880,716,041 | 839.92 |

> 注：第三个 `tintitu` 仓库是**唯一**一个能一次拿到 ~208 MB int8 流式 paraformer 的成品包。它是对上游同一权重的重新打包，README 声明上游制品 SHA256 为 `5462a1fce42693deae572af1e8c4687124b12aa85fe61ff4d3168bb5280e205f`，大小 1,047,319,737 字节（与官方归档一致，可交叉验证）。

---

## 2. 所有流式中文/中英双语模型的体积排序（按实际下载的 .tar.bz2 精确字节）

几十 MB ~ 200 MB 区间的候选（**这就是可用的"小体积流式中文"全部候选**）：

| # | 字节数 | MB | 名称 | 语言 | 备注 |
|---|---|---|---|---|---|
| 1 | 21,264,113 | **20.28** | `sherpa-onnx-streaming-zipformer-small-ctc-zh-int8-2025-04-01.tar.bz2` | 中文 | **最小**，int8 CTC |
| 2 | 53,443,380 | **51.83** | `sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23-mobile.tar.bz2` | 中文 | 14M 模型的 mobile 版 |
| 3 | 57,020,894 | **54.38** | `sherpa-onnx-streaming-zipformer-ctc-multi-zh-hans-int8-2023-12-13.tar.bz2` | 中文 | int8 CTC |
| 4 | 62,041,550 | **59.17** | `sherpa-onnx-streaming-zipformer-multi-zh-hans-int8-2023-12-13.tar.bz2` | 中文 | int8 transducer |
| 5 | 74,004,050 | **70.58** | `sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23.tar.bz2` | 中文 | fp32+int8 都含 |
| 6 | 87,170,593 | **83.13** | `sherpa-onnx-streaming-zipformer-small-ctc-zh-2025-04-01.tar.bz2` | 中文 | fp32 CTC |
| 7 | 119,955,475 | **114.40** | `sherpa-onnx-streaming-zipformer-ctc-multi-zh-hans-fp16-2023-12-13.tar.bz2` | 中文 | fp16 |
| 8 | 122,843,077 | **117.15** | `sherpa-onnx-streaming-zipformer-multi-zh-hans-fp16-2023-12-13.tar.bz2` | 中文 | fp16 |
| 9 | 127,965,713 | **122.04** | `sherpa-onnx-streaming-zipformer-ctc-zh-int8-2025-06-30.tar.bz2` | 中文 | int8 CTC |
| 10 | 132,634,597 | **126.49** | `sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30.tar.bz2` | 中文 | int8 transducer |
| 11 | 133,894,723 | **127.69** | `sherpa-onnx-x-asr-1920ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05.tar.bz2` | 中英 | int8 + 标点 |
| 12 | 133,895,136 | **127.69** | `sherpa-onnx-x-asr-480ms-...-zh-en-punct-int8-2026-06-05.tar.bz2` | 中英 | int8 + 标点 |
| 13 | 133,895,831 | **127.69** | `sherpa-onnx-x-asr-960ms-...-zh-en-punct-int8-2026-06-05.tar.bz2` | 中英 | int8 + 标点 |
| 14 | 133,898,007 | **127.70** | `sherpa-onnx-x-asr-160ms-...-zh-en-punct-int8-2026-06-05.tar.bz2` | 中英 | int8 + 标点 |
| 15 | 134,366,193 | **128.14** | `sherpa-onnx-x-asr-1920ms-...-zh-en-int8-2026-06-05.tar.bz2` | 中英 | int8 |
| 16 | 134,368,873 | **128.14** | `sherpa-onnx-x-asr-960ms-...-zh-en-int8-2026-06-05.tar.bz2` | 中英 | int8 |
| 17 | 134,369,642 | **128.14** | `sherpa-onnx-x-asr-480ms-...-zh-en-int8-2026-06-05.tar.bz2` | 中英 | int8 |
| 18 | 134,370,008 | **128.15** | `sherpa-onnx-x-asr-160ms-...-zh-en-int8-2026-06-05.tar.bz2` | 中英 | int8 |
| 19 | 346,965,352 | 330.89 | `sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20-mobile.tar.bz2` | 中英 | mobile |
| 20 | 357,630,934 | 341.06 | `sherpa-onnx-streaming-zipformer-small-bilingual-zh-en-2023-02-16-mobile.tar.bz2` | 中英 | mobile |
| 21 | 458,187,351 | 436.96 | `sherpa-onnx-streaming-zipformer-small-bilingual-zh-en-2023-02-16.tar.bz2` | 中英 | fp32 |
| 22 | 511,274,346 | 487.59 | `sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20.tar.bz2` | 中英 | fp32 |
| — | **1,047,319,737** | **998.80** | `sherpa-onnx-streaming-paraformer-bilingual-zh-en.tar.bz2` | 中英 | **paraformer** |
| — | **1,047,671,211** | **999.14** | `sherpa-onnx-streaming-paraformer-trilingual-zh-cantonese-en.tar.bz2` | 中粤英 | **paraformer** |

### Rockchip NPU 专用（非桌面 CPU，仅备注）
`rk3566/rk3568/rk3562/rk3588/rk3576-streaming-zipformer-small-bilingual-zh-en-2023-02-16.tar.bz2`
= 49,575,847 / 49,575,989 / 49,637,927 / 49,689,781 / 49,945,203 B（47.28 ~ 47.63 MB），中英双语，NPU 转换版。

### 未能确认语言的条目（不编造，如实标注）
`sherpa-onnx-streaming-zipformer-ctc-small-2024-03-18.tar.bz2` = 184,604,253 B = 176.05 MB。
其 HF 仓库 `csukuangfj/sherpa-onnx-streaming-zipformer-ctc-small-2024-03-18` 返回 **401**，官方文档三页均未收录，**语言无法确认**（从命名看很可能是英文 librispeech small），故不列入中文候选。

---

## 3. 体积最小的几个（回答第 2 问）

**流式中文/中英双语，最小的 5 个：**

| 排名 | MB | 字节数 | 名称 |
|---|---|---|---|
| 1 | **20.28** | 21,264,113 | `sherpa-onnx-streaming-zipformer-small-ctc-zh-int8-2025-04-01.tar.bz2` |
| 2 | **51.83** | 53,443,380 | `sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23-mobile.tar.bz2` |
| 3 | **54.38** | 57,020,894 | `sherpa-onnx-streaming-zipformer-ctc-multi-zh-hans-int8-2023-12-13.tar.bz2` |
| 4 | **59.17** | 62,041,550 | `sherpa-onnx-streaming-zipformer-multi-zh-hans-int8-2023-12-13.tar.bz2` |
| 5 | **70.58** | 74,004,050 | `sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23.tar.bz2` |

如果只下 int8 文件本身（从 hf-mirror 单文件下载），还能更小：

| 模型 | int8 文件构成 | 合计字节 | 合计 MB |
|---|---|---|---|
| `streaming-zipformer-small-ctc-zh-int8-2025-04-01` | model.int8.onnx 26,342,340 + bbpe.model 255,180 + tokens.txt 13,366 | 26,610,886 | **25.38** |
| `streaming-zipformer-zh-14M-2023-02-23` | encoder.int8 21,621,684 + decoder.int8 1,888,682 + joiner.int8 1,795,562 + tokens.txt 48,697 | 25,354,625 | **24.18** |
| `streaming-zipformer-ctc-multi-zh-hans-int8-2023-12-13` | ctc-...-int8.onnx 70,872,379 + bpe.model 263,956 + tokens.txt 18,626 | 71,154,961 | **67.86** |
| `streaming-zipformer-multi-zh-hans-int8-2023-12-13` | encoder.int8 70,104,213 + decoder 5,165,084 + joiner.int8 1,033,417 | 76,302,714 | **72.77** |
| `streaming-paraformer-bilingual-zh-en` | encoder.int8 165,462,184 + decoder.int8 71,664,561 + tokens.txt 75,756 | 237,202,501 | **226.22** |

> 关键：`zh-14M` 的 int8 全套只要 **24.18 MB**，这是整个生态里最小的、完整的流式中文 zipformer-transducer。

---

## 4. "约 70MB 的 streaming paraformer 中文模型"——存在性判定

### 判定：**不存在。**

- 官方文档 `online-paraformer/index.html` 明确只列 2 个流式 paraformer（bilingual-zh-en、trilingual-zh-cantonese-en）。
- GitHub `asr-models` release 498 个资产里，名字同时含 `streaming` 且含 `paraformer` 的**只有 2 个**，就是上面那 1,047,319,737 与 1,047,671,211 字节。
- 全 HF 搜索 `paraformer-zh-streaming` / `streaming-paraformer` / `streaming paraformer int8` / `paraformer-zh`，得到的所有含 "streaming" 的 paraformer 仓库只有 7 个（csukuangfj 3 个 + funasr 1 个 + ifreeking 1 个 + tintitu 1 个 + `csukuangfj/streaming-paraformer-zh`），**没有任何一个的体积在 200MB 以下**（最小的成品打包是 tintitu 的 208.63 MB zip，且它仍是同一份 ~1GB 权重的 int8 子集）。
- **最小的是 998.80 MB。**

如果用户坚持"70MB 的 paraformer"，那只能是**误把 `decoder.int8.onnx`（68.34 MB）当成了整个模型**，或者把 **zipformer** 说成了 paraformer。

**推荐替代（真正的"几十 MB 流式中文"）**：
- 要最小 → `sherpa-onnx-streaming-zipformer-small-ctc-zh-int8-2025-04-01`（20.28 MB 压缩包 / 25.38 MB 解压 int8）
- 要最小且是完整 transducer（带 joiner，精度通常更好）→ `sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23` int8 全套（24.18 MB）
- 要在"中文识别质量"和体积间平衡、覆盖 14k 小时多中文数据集 → `sherpa-onnx-streaming-zipformer-multi-zh-hans-int8-2023-12-13`（59.17 MB 压缩包 / int8 72.77 MB）

---

## 5. 下载 URL

### 5.1 GitHub Release 归档（走 gh-proxy.com 包装，已实测 206/200）
前缀：`https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/`

- `sherpa-onnx-streaming-zipformer-small-ctc-zh-int8-2025-04-01.tar.bz2` → 21,264,113 B
- `sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23.tar.bz2` → 74,004,050 B
- `sherpa-onnx-streaming-zipformer-multi-zh-hans-int8-2023-12-13.tar.bz2` → 62,041,550 B
- `sherpa-onnx-streaming-zipformer-ctc-multi-zh-hans-int8-2023-12-13.tar.bz2` → 57,020,894 B
- `sherpa-onnx-streaming-paraformer-bilingual-zh-en.tar.bz2` → 1,047,319,737 B
- `sherpa-onnx-streaming-paraformer-trilingual-zh-cantonese-en.tar.bz2` → 1,047,671,211 B
- `sherpa-onnx-paraformer-zh-small-2024-03-09.tar.bz2` → 77,920,048 B（**离线**，就是那个 ~70MB 的中文 paraformer）

离线版镜像（单文件，70.80 MB）：
```
https://hf-mirror.com/tintitu/sherpa-paraformer-zh-small-2024-03-09/resolve/main/sherpa-paraformer-zh-small-2024-03-09.zip
# 或直接镜像原始 tar.bz2（74.31 MB）
https://hf-mirror.com/TinyQ/sherpa-onnx-paraformer-zh-small/resolve/main/sherpa-onnx-paraformer-zh-small-2024-03-09.tar.bz2
```

### 5.2 hf-mirror.com 单文件（**推荐**，可只下 int8，绕过 1GB 压缩包）
```
# 最小的流式中文模型（20.28MB 归档 / 25.12MB 单 onnx）
https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-zipformer-small-ctc-zh-int8-2025-04-01/resolve/main/model.int8.onnx
https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-zipformer-small-ctc-zh-int8-2025-04-01/resolve/main/tokens.txt
https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-zipformer-small-ctc-zh-int8-2025-04-01/resolve/main/bbpe.model

# zh-14M int8 三件套（共 24.18MB）
https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23/resolve/main/encoder-epoch-99-avg-1.int8.onnx
https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23/resolve/main/decoder-epoch-99-avg-1.int8.onnx
https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23/resolve/main/joiner-epoch-99-avg-1.int8.onnx
https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23/resolve/main/tokens.txt

# multi-zh-hans int8（72.77MB）
https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-zipformer-multi-zh-hans-int8-2023-12-13/resolve/main/encoder-epoch-20-avg-1-chunk-16-left-128.int8.onnx
https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-zipformer-multi-zh-hans-int8-2023-12-13/resolve/main/decoder-epoch-20-avg-1-chunk-16-left-128.onnx
https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-zipformer-multi-zh-hans-int8-2023-12-13/resolve/main/joiner-epoch-20-avg-1-chunk-16-left-128.int8.onnx
https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-zipformer-multi-zh-hans-int8-2023-12-13/resolve/main/tokens.txt

# 流式 paraformer int8 两件套（226.22MB，无需下 1GB 归档）
https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-paraformer-bilingual-zh-en/resolve/main/encoder.int8.onnx
https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-paraformer-bilingual-zh-en/resolve/main/decoder.int8.onnx
https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-paraformer-bilingual-zh-en/resolve/main/tokens.txt
```
hf-mirror 实测：`Range: bytes=0-0` 在 0.6~1.9 秒内返回 `206` 且 `Content-Range` 的 total 与 API 报的 size 完全一致，单文件下载通道正常。

---

## 6. int8 量化版本情况（回答第 5 问）

| 模型 | 有 int8？ | int8 大小 | 备注 |
|---|---|---|---|
| streaming-paraformer-bilingual-zh-en | ✅ | encoder.int8 165,462,184 (157.80MB) + decoder.int8 71,664,561 (68.34MB) = **226.14 MB** | 归档里 fp32 与 int8 同时存在 |
| streaming-paraformer-trilingual-zh-cantonese-en | ✅ | encoder.int8 166,362,800 + decoder.int8 72,062,549 = **227.38 MB** | 同上 |
| streaming-zipformer-small-ctc-zh-int8-2025-04-01 | ✅ 纯 int8 发行 | **25.12 MB** 单文件 | 官方主推就是 int8（fp32 版另发，83.13MB 归档） |
| streaming-zipformer-zh-14M-2023-02-23 | ✅ | encoder.int8 21,621,684 + decoder.int8 1,888,682 + joiner.int8 1,795,562 = **24.13 MB** | 归档 70.58MB 内含 fp32+int8 |
| streaming-zipformer-multi-zh-hans-2023-12-13 | ✅ | encoder.int8 70,104,213 + decoder 5,165,084 + joiner.int8 1,033,417 = **72.77 MB** | 独立 `-int8` 归档 59.17MB；fp16 另发 |
| streaming-zipformer-ctc-multi-zh-hans-2023-12-13 | ✅ | ctc-...int8.onnx **67.59 MB** | 独立 `-int8` 归档 54.38MB |
| streaming-zipformer-ctc-zh-int8-2025-06-30 | ✅ 纯 int8 发行 | model.int8.onnx **154.77 MB** | 归档 122.04MB |
| streaming-zipformer-zh-int8-2025-06-30 | ✅ | encoder.int8 161,141,793 + decoder 5,165,083 + joiner.int8 1,033,416 = **159.59 MB** | 归档 126.49MB |
| streaming-zipformer-small-ctc-zh-2025-04-01 | ❌ fp32 归档 | — | model.onnx 91,497,053 (87.26MB) |
| streaming-zipformer-small-bilingual-zh-en-2023-02-16 | ✅ | 文档 `ls -lh`：encoder.int8 ≈41M + decoder.int8 3.4M + joiner.int8 3.1M ≈ **47.5 MB** | 文档为四舍五入值 |
| ifreeking/sherpa-onnx-streaming-paraformer-bilingual-zh-en | ❌ | — | **只有 fp32**，无 int8 |
| tintitu/sherpa-streaming-paraformer-zh-en-int8 | ✅ | 单 zip **208.63 MB**（内含 int8 两件 + tokens） | 第三方重打包 |

---

## 7. 流式模型需要哪些额外文件（回答第 6 问）

**是的，都会需要。** 流式 sherpa-onnx 模型不是单文件，下载归档时这些文件都在压缩包里；若从 HF 单文件下载必须逐个取全。

| 模型类型 | 必需文件 | 说明 |
|---|---|---|
| **zipformer-transducer**（`zh-14M`、`multi-zh-hans`、`bilingual-zh-en`） | `encoder.onnx` + `decoder.onnx` + `joiner.onnx` + `tokens.txt` | **三个 onnx 缺一不可**。`tokens.txt` 必需。部分模型还带 `bpe.model`/`bpe.vocab`（用于 `--modeling-unit=bpe` 的热词/建模单元），greedy 解码可不传。14M 模型归档里还有 `64/`、`96/` 两个 chunk size 子目录，默认用根目录（chunk 32） |
| **zipformer2-CTC**（`small-ctc-zh-*`、`ctc-multi-zh-hans-*`、`ctc-zh-*`） | `model.onnx`（或 `model.int8.onnx`）+ `tokens.txt` | **单 onnx**，无 encoder/decoder/joiner 之分。但 `small-ctc-zh-*` **额外需要 `bbpe.model`**（byte-BPE，vocab 1000），官方 `ls` 里明确列出且用 `--tokens` 指向 tokens.txt；`ctc-multi-zh-hans-*` 需 `bpe.model` |
| **paraformer（流式，`OnlineParaformer`）** | `encoder.onnx` + `decoder.onnx` + `tokens.txt` | **没有 joiner**。trilingual 版额外带 `am.mvn`（11,203 字节，特征归一化，建议一并下载）。官方文档 f32/int8 两组示例只用 `--encoder`、`--decoder`、`--tokens` 三个参数 |

补充要点：
- **`tokens.txt` 是所有模型的硬性依赖**，官方示例命令行一定有 `--tokens=.../tokens.txt`。
- paraformer 与 zipformer **不能混用参数**：paraformer 走 `OnlineParaformerModelConfig(encoder, decoder)`；zipformer-transducer 走 `OnlineTransducerModelConfig(encoder, decoder, joiner)`；CTC 走 `OnlineZipformer2CtcModelConfig(model)`。
- 量化版可以混搭：如 `streaming-zipformer-zh-int8-2025-06-30` 用的是 `encoder.int8.onnx` + `joiner.int8.onnx` 但 `decoder.onnx` 是 fp32（decoder 太小，量化收益低）——**不能想当然认为带 `-int8` 的模型三个文件都是 int8**，要按实际文件名取。
- Windows 下若输出中文乱码，官方提示先执行 `CHCP 65001`。

---

## 8. 一句话给决策用

**"约 70MB 的 streaming paraformer 中文模型"不存在**——流式 paraformer 全生态只有 998.80MB / 999.14MB 两个（中英、中粤英），连 int8 子集也要 226MB。

**但"约 70MB 的中文 paraformer 模型"确实存在，只是它是离线的**：`sherpa-onnx-paraformer-zh-small-2024-03-09`（77,920,048 B = 74.31 MB tar.bz2；第三方重打包 zip 74,236,760 B = **70.80 MB**），INT8、中文、只有 `model.int8.onnx` + `tokens.txt`——**不能边说边出字**。用户的"约 70MB paraformer"很可能就是它，被误当成流式。

**真正几十 MB 的流式中文模型是 zipformer 家族**：最小 20.28 MB（`streaming-zipformer-small-ctc-zh-int8`），最小完整 transducer 24.18 MB（`zh-14M` int8 三件套），平衡体积与质量推荐 59.17 MB（`multi-zh-hans-int8-2023-12-13`）。

即：**要流式 → 必须放弃 paraformer，改用 zipformer（最小 20~24MB）；要 paraformer → 只能接受 226MB(int8) / 998MB(fp32) 的流式版，或退让为 74MB 的离线版。**

### 决策矩阵

| 需求 | 推荐模型 | 下载体积 | 说明 |
|---|---|---|---|
| 流式 + 最小 | `sherpa-onnx-streaming-zipformer-small-ctc-zh-int8-2025-04-01` | 21,264,113 B (20.28 MB) | 纯中文，byte-BPE，单 onnx + bbpe.model + tokens.txt |
| 流式 + 小 + 精度更好 | `sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23` | int8 全套 24.18 MB | 中文，WenetSpeech，transducer 三件套 |
| 流式 + 中英双语 + 小 | `sherpa-onnx-streaming-zipformer-multi-zh-hans-int8-2023-12-13` | 62,041,550 B (59.17 MB) | 中文（14k 小时多数据集），非双语；双语最小可用是 `small-bilingual-zh-en-2023-02-16` int8 ≈47.5MB |
| 流式 + 必须 paraformer | `sherpa-onnx-streaming-paraformer-bilingual-zh-en` | int8 子集 226.22 MB / 全文 998.80 MB | 唯一选择，中英双语 |
| 非流式 + 中文 paraformer + 70MB | `sherpa-onnx-paraformer-zh-small-2024-03-09` | 77,920,048 B (74.31 MB) | **离线**，INT8，极简两文件 |

