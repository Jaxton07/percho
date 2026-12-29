# 桌面端本地语音

## 试用

在桌面应用的输入框中点发送键旁的麦克风。第一次点击会提示下载中英文识别包，确认后从 [sherpa-onnx 发布页](https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models) 获取。安装完成后再次点击才会打开麦克风。无需配置聊天模型或 API 密钥。

1. 等待计时和音量条出现，正常说一句话。可以在一次听写中切换普通话和英语。换语言时停顿一两秒，方便分段。
2. 预览中的文字可能修订。按 Enter 或点红色停止键，最终文字才会插入光标位置或替换选区。草稿支持继续编辑、撤销，发送须手动确认。
3. 按 Esc 或点预览旁的 × 取消。切换会话、窗口被隐藏时也会终止听写。单次上限 5 分钟，到时自动收尾并插入草稿。
4. 助手回复结束后，在复制按钮旁点喇叭朗读正文，再点一次停止。按句选择本地中文或英文声音，跳过围栏代码块、图片和裸网址。中文句子里的短缩写保留在原句中，较长的英文短语会切换英文声音。启动听写会停止朗读。
5. 在「设置 → 通用 → 本地朗读」点击下载 Kokoro 语音包。安装期间请保持设置页打开，可以取消。安装完成后自动使用 Kokoro，也可切回系统声音。中英文各提供三种神经音色，默认普通话女声 19 和美式英语 Maple。可分别试听，语速可调到 0.8 至 1.2 倍，默认 0.95 倍。

只在 Electron 桌面工作台提供。SSH 会话也由桌面机器听写。局域网网页没有麦克风入口。语音输入与给模型添加原声音频文件是两条独立路径。用户主动发送后，转写文字按普通草稿的方式进入会话，会交给选用的模型或远端执行环境。

## 本地处理与占用

- [麦克风采集](../packages/desktop/src/renderer/src/components/composer/dictation/microphone.ts) 请求单声道、回声消除和降噪。AudioWorklet 在 16 kHz 下每 2,048 个采样交付一块。音频不写入文件，也不作为附件上传。IPC 按顺序处理，积压超过 10 秒时终止，结束时先排空最后一个短块。
- [主进程](../packages/desktop/src/main/dictation/service.ts) 校验工作台主框架和本次操作 ID。只在听写期间允许该窗口请求音频，不开放摄像头或屏幕录制。加载识别器与打开麦克风并行，加载完成前的帧保留在有界队列中。
- [本地识别](../packages/desktop/src/main/dictation/recognizer.ts) 使用 [X-ASR](https://github.com/Gilgamesh-J/X-ASR) 中英流式标点版，480 ms 分块。编码器和联合网络为 INT8，解码器为浮点。通过 sherpa-onnx-node 2.0.4 在单个 CPU 推理线程上贪心解码，无需 GPU。网络只用于安装语音包。首次下载 133,895,136 字节，解压保留 169,227,953 字节。另有随程序分发的运行库，本机 macOS arm64 约 36 MiB。
- [安装器](../packages/desktop/src/main/dictation/pack.ts) 限制下载长度，校验压缩包与四个文件的 SHA-256，通过系统 tar 选择性解压。Linux 需要 tar 和 bzip2。开发环境缓存位于 `packages/desktop/.local/dictation/`，发行版位于 Electron 的 `userData/dictation/`，退出应用后可移走该目录。安装时需要同时容纳压缩包和解压文件。
- 平常不加载权重。使用独立进程，取消或窗口销毁时终止，正常结束后保温 30 秒，每个进程最多处理 10 次听写。每次听写都新建识别流，单次听写内长停顿后重置已有流，限制原生缓冲区增长。
- 未安装 Kokoro 或选择系统声音时，[朗读](../packages/desktop/src/renderer/src/lib/read-aloud.ts) 仅使用 Web Speech API 中标为 `localService` 的系统声音。优先选择已安装的增强或高品质声音，缺少对应语言时提示。不会自动下载或改用网络语音。

### 本地神经朗读

[合成器](../packages/desktop/src/main/reading/synthesizer.ts) 使用 [Kokoro-82M v1.1-zh](https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh) 的 INT8 版本。通过 [sherpa-onnx 语音包](https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models) 安装，复用听写的原生运行库。下载 `kokoro-int8-multi-lang-v1_1.tar.bz2` 共 147,082,503 字节，解压并校验模型、音色、词典、数字规则和许可等文件，保留 176,356,055 字节。开发缓存位于 `packages/desktop/.local/reading/`，发行版为 `userData/reading/`，退出后可移走。仅下载时需要联网。语音合成只在桌面端运行，正常使用不保存合成音频。

[朗读进程](../packages/desktop/src/main/reading/service.ts) 按需启动，使用两个 CPU 推理线程生成 24 kHz 单声道音频。[播放器](../packages/desktop/src/renderer/src/lib/neural-reading.ts) 按句和词界分段，普通话每段最多 24 个字符，英语最多 80 个字符，播放时提前合成下一段。长句或系统繁忙时可能有停顿。英语数字先转为英文，词表之外的英文缩写尝试按字母拼读。人名、专有名词、数字和中英混读仍然可能读错。可参考[官方音色表](https://k2-fsa.github.io/sherpa/onnx/tts/all/Chinese-English/kokoro-multi-lang-v1_1.html)。

开始神经合成前会释放闲置的听写进程。最后一段生成完、点击停止或页面关闭时释放合成进程。每次新朗读都要重新加载。Apple M1 Pro、16 GB 的开发环境下，隔离配置的静音 Electron 窗口中实际点击设置页试听，默认 0.95 倍速。下表从点击计时至首次调用 Web Audio 播放，不含扬声器输出延迟。

| 音色 | 首段开始播放 | 两段合成音频合计 |
|---|---:|---:|
| 普通话女声 19 | 4.31 秒 | 7.90 秒 |
| 普通话男声 58 | 3.91 秒 | 8.12 秒 |
| 美式英语 Maple | 3.91 秒 | 4.69 秒 |

三次试播每 60 ms 采样，合成进程工作集峰值约 516 MiB，不含桌面其他进程。三次播完均已退出，也验证了首段合成途中取消会退出且不再播放。样本只代表本机的短句体验，长文内存和等待时间可能不同。

## 先测试纯代码的边界

参考[用代码做启发式实验的思路](https://trinkle23897.github.io/beating-neural-nets/)，先测试在词表全部已知、词序不限的有利条件下，纯模板匹配能否处理自然连读。[独立脚本](../scripts/speech/templates.py) 只用 NumPy 实现 MFCC、余弦距离和动态规划。每个词有一段单独的读音，识别过程没有神经网络。语料由 macOS 的语音合成器离线导出，不能用作真人评估。基准词表是 31 个中文词、29 个英文词。

下表为每组 6 句中整句完全正确的数量。调参只使用开发句，搜索模板降采样、差分特征权重和切词代价的 24 种组合。新句子重排同一词表，换声测试用相同新句，将 Tingting、Samantha 分别换成 Meijia、Daniel。

| 输入 | 中文 | 英文 |
|---|---:|---:|
| 单词原音拼接，自检 | 6 | 6 |
| 开发句连读，初始参数 | 4 | 0 |
| 开发句连读，调参后 | 5 | 2 |
| 新句连读，同一声音 | 5 | 1 |
| 新句连读，换声音 | 1 | 0 |
| 应用识别器，新句连读，换声音 | 6 | 5 |

英文弱读、词间连读和换人都会破坏模板匹配。即使假设所有词已经录过，准确率也不足以支持自由输入。模板实验保留在脚本中。应用里用手写代码处理静音、分段、文本整理和资源回收，将声学识别留给小模型。

## 真人朗读样本对比

Apple M1 Pro，16 GB，Node 24。中文从 AISHELL-1 测试集第一分片每隔 32 条取一条，73 段。英文取 LibriSpeech dummy 的全部 73 段，只有一位说话人。总时长 843.74 秒。统一转成 16 kHz 单声道 PCM，忽略大小写、空格和大部分标点，保留英文词内撇号。用编辑距离除以参考字符或单词总数。下表的分子为替换、插入和删除的总数，越小越好。

| 识别方式 | 使用的文件总大小 | 中文错误 / 1,043 字 | 英文错误 / 1,150 词 |
|---|---:|---:|---:|
| Zipformer small 中英版，贪心 | 60 MB | 74 | 237 |
| 同上，4 条候选路径 | 60 MB | 73 | 205 |
| X-ASR 160 ms，贪心 | 169 MB | 43 | 65 |
| X-ASR 480 ms，贪心 | 169 MB | 36 | 64 |
| X-ASR 480 ms，4 条候选路径 | 169 MB | 39 | 62 |
| 桌面端解码代码，含静音检测 | 169 MB | 36（3.45%） | 63（5.48%） |

原始模型对照每 100 ms 喂一次数据。应用使用 128 ms 块，包含真实收尾和静音逻辑。同一批数据也用于选型，结果是开发测量。它无法预测日常口语、带噪录音、远场、方言、技术名词和中英混说的实际错误率。识别内容可能丢词或出现错误标点，建议核对后再发。

### 选型后的独立复测

固定参数后，另取 192 段未参与调参的录音。中文取同一分片从第 17 条开始每隔 32 条一条，与上表的音频条目不重叠，可能包含相同说话人。英文改用 LibriSpeech test-clean，按文件顺序取每位说话人的第 2、8 和 18 条，共 40 人。

| 样本 | 结果 | 归一化后整句全对 |
|---|---:|---:|
| 普通话 72 段 | 56 / 1,071 字，字符错误率 5.23% | 49 / 72 |
| 英语 120 段 | 120 / 2,803 词，单词错误率 4.28% | 62 / 120 |

同一批 1,428 秒录音在 Node 进程里连续处理，始终不退出时峰值 RSS 达到 1,551 MiB。按桌面每 10 次回收策略拆成 20 个顺序执行的进程，最高单进程峰值降到 744 MiB，两个语言的错误数均未变化。包含启动和初始化共耗时 111.74 秒，约为实时速度的 12.8 倍。这一数据衡量批处理吞吐量，不能直接用来估计说话后多久能看到第一个字。

### 噪声实验

取开发集每四条中的第一条，固定随机种子，加整段信噪比 10 dB 的白噪声。中文错误从 16 / 297 增到 23 / 297，英文从 21 / 304 增到 43 / 304。再用手写频域滤波器估算底噪并衰减噪声频段，带噪时中文错 29 字、英文错 41 词，干净时分别错 17 字、22 词。考虑到收益不稳定，而且用到了整段未来音频，保留为离线实验。应用仅请求 Chromium 采集端降噪。本项数据直接送给解码器，未经过浏览器和真实麦克风。

### 延迟和内存

- 应用解码器单进程连续跑 146 条，模型初始化 2.18 秒，解码用时 67.27 秒，约为音频时长的 8%。首个非空结果的音频进度中位数 1.66 秒，含音频自身的前导静音。结束时收尾用时 P50 为 61 ms，P95 为 109 ms。以上不含麦克风、界面和 IPC 的开销。
- 该批处理不模拟桌面端的进程回收，峰值 RSS 648 MiB。另一次早期测试的峰值达 1,076 MiB，原生内存随垃圾回收和系统压力变化。不要把权重大小当成内存上限。
- 交替送入两种语言共 110 段，每 40 段模拟一次新的听写。长停顿时每段重建识别流的测试峰值为 823 MiB，复用并重置后为 552 MiB。独立测试 20.48 秒全零音频，解码侧耗时从约 1.36 秒降到约 5 ms。这里没有计算采集、传输开销。RMS 阈值为 0.001，保留最多 384 ms 前导音频，连续 1.28 秒近静音后分段。极轻的声音仍可能被忽略，有背景声时也可能无法跳过静音。
- 37 条子集上，末尾补 480 ms 静音时中英文分别错 21 字、25 词，补 960 ms 时为 16 字、21 词。应用选择 960 ms。补入的是一次性送给解码器的零值采样，无需等待 960 ms。
- 独立配置下运行 Electron，用 Chromium 虚拟麦克风和 Web Audio 回放合成句。英语及先中文再英语的三次测试中，识别进程峰值工作集约为 391 至 400 MiB，未包含桌面其他进程。已验证下载校验、实时预览、点击停止、Enter 确认、Esc 取消、原草稿保留、音轨关闭和空闲进程退出。未采集实体麦克风。系统声音路径验证了本机提供中英文声音及模拟的选择、取消和错误处理，没有外放试听。
- 对 37 条子集测试了在开头增加 160、320、480、640、800 ms 空白。320 ms 在子集表现较好，但扩大到 146 条后，能提前预览的样本中位进度降到 1.28 秒，英文错误从 63 增至 73，中文从 36 降至 35，且有一条直到结束才出现文字。因此没有加入这个技巧。

## 复现

在仓库根目录安装锁定的依赖，启动桌面应用并按提示安装语音包。运行下面的测量使用 Node 24。Python、NumPy、PyArrow 和 FFmpeg 仅用于准备测试数据或运行模板实验。所有样本和基准结果都放在本机忽略目录。脚本会记录原文与识别结果，使用个人录音时请留意这些文件。

```sh
npm ci
npm run dev
```

准备数据时把以下公开文件保存到 `.local/asr-eval/`，按表内的文件名命名。如果只测试模板匹配，无需下载数据集。

| 文件 | 数据源 | SHA-256 |
|---|---|---|
| zh.parquet | [AISHELL-1 test 第 1 分片](https://huggingface.co/datasets/AudioLLMs/aishell_1_zh_test/resolve/main/data/test-00000-of-00003.parquet) | `2466b1e851147943d4a2c46e1dddc8a70a45b733065c7f6a86e44bd88d5579c6` |
| en.parquet | [LibriSpeech dummy validation](https://huggingface.co/datasets/hf-internal-testing/librispeech_asr_dummy/resolve/main/clean/validation-00000-of-00001.parquet) | `4e69a06fa5edc90921e5e7e39a7084881f8b3ed9c805c574f4f39c6fde27c603` |
| clean.parquet | [LibriSpeech test-clean](https://huggingface.co/datasets/openslr/librispeech_asr/resolve/main/clean/test/0000.parquet) | `7113aa4c3cf963fb54697145719a7725f984c8836d1c494a554cbb9f1a017df0` |

```sh
D=.local/asr-eval
PACK=packages/desktop/.local/dictation/x-asr-480-fa5f63d618
mkdir -p "$D"
python3 scripts/speech/corpus.py "$D"
node scripts/speech/bench.mjs "$D/samples.json" "$PACK" --app > "$D/dev.jsonl"
python3 scripts/speech/corpus.py "$D" --held-out
node scripts/speech/bench.mjs "$D/held-out.json" "$PACK" --app > "$D/check.jsonl"
node scripts/speech/lifecycle.mjs "$D/held-out.json" "$PACK" > "$D/processes.jsonl"
python3 scripts/speech/noise.py "$D"
for profile in snr10 filtered filtered-clean; do
  node scripts/speech/bench.mjs "$D/$profile.json" "$PACK" --app > "$D/$profile.jsonl"
done

# macOS 已安装对应四种声音时，静默生成开发句、新句和换声测试
VECLIB_MAXIMUM_THREADS=1 python3 scripts/speech/templates.py "$D/units"
node scripts/speech/bench.mjs "$D/units/synthetic.json" "$PACK" --app > "$D/synthetic.jsonl"

# 两条单声道 16 kHz WAV，可替换为自己的测试句
node scripts/speech/pauses.mjs "$PACK" "$D/zh-0.wav" "$D/en-0.wav"
node scripts/speech/pauses.mjs "$PACK" "$D/en-0.wav" "$D/zh-0.wav" --stress
```

基准脚本把汇总写到标准错误。去掉 `--app` 后可依次传入候选路径数、补静音秒数和线程数，例如 `node scripts/speech/bench.mjs "$D/samples.json" "$PACK" 4 0.96 1`。用于对比的两个包来自同一发布页，名称为 `sherpa-onnx-streaming-zipformer-small-bilingual-zh-en-2023-02-16` 和 `sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05`。使用各自解压目录，选 INT8 编码器和联合网络、浮点解码器。每个配置单独启动 Node，勿将基准时间和桌面响应时间混用。
