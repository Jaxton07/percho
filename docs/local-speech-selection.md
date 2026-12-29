# Percho 桌面语音模型选型

**推荐保留 X-ASR 480 ms 和 Kokoro v1.1-zh 的 INT8 版本作为当前组合。** 这是对离线、中英文、低占用、桌面三平台和边说边出字的综合取舍。下文将 Percho 本机实验、上游模型评测和待验证的推断分开。桌面实测环境为 Apple M1 Pro、16 GB，Windows 和 Linux 的运行表现还需实测。

## 听写

### 选择 X-ASR 480 ms 的依据

[当前识别器](../packages/desktop/src/main/dictation/recognizer.ts)只用一个 CPU 推理线程。它在用户说话时持续处理新的音频块，预览文字可以修订。使用同一套中英模型，自带标点。[上游](https://k2-fsa.github.io/sherpa/onnx/x-asr/index.html)提供 160、480、960、1920 ms 的流式版本。这里的时长指模型分块，用户第一次看到文字还要考虑模型加载、开头的静音和上下文。

下面是[开发集选型实验](local-speech.md#真人朗读样本对比)的结果。每个候选用同一组 73 段中文、73 段英文，一线程、贪心解码、结尾补 960 ms 静音。[脚本](../scripts/speech/bench.mjs)按中文字符错误率（CER）和英文词错误率（WER）统计，越低越好。这一轮英文只有一个说话人。

| 候选 | 使用的文件大小 | 中文 CER | 英文 WER |
|---|---:|---:|---:|
| Zipformer small 中英 | 60 MB | 7.09% | 20.61% |
| X-ASR 160 ms | 169 MB | 4.12% | 5.65% |
| X-ASR 480 ms | 169 MB | 3.45% | 5.57% |

从 160 ms 换到 480 ms，中文少错 7 个字，英文只少错 1 个词。对 480 ms 保留四条候选路径，中文多错 3 字、英文少错 2 词，单轮解码用时占音频时长的比例从 0.140 增至 0.218，因此沿用贪心解码。[另取 192 段复测](local-speech.md#选型后的独立复测)时，用桌面端的静音和收尾逻辑得到中文 5.23%、英文 4.28%。这些数据来自真人朗读，尚不能预测中英技术口述的准确率。

### 为什么用 INT8

[同款带标点的 480 ms 下载包](https://k2-fsa.github.io/sherpa/onnx/x-asr/index.html)从 FP32 约 584 MB 减到 INT8 约 134 MB，节约约 77%。[实际安装清单](../packages/desktop/src/main/dictation/pack.ts)中的编码器和联合网络用了 INT8，解码器仍是浮点。量化主要减少权重存储，运行时还需要中间张量和音频缓冲区。上游说明浮点版准确率略高，本机未对相同模型的不同精度做受控对比。继续降到 INT4 是否更快、会多错几个字，还需要实测。

### Qwen3-ASR 可以带来什么

[Qwen3-ASR 模型卡](https://huggingface.co/Qwen/Qwen3-ASR-0.6B)列出了 30 种语言和 22 种中文方言。若有方言、口音、多语言和复杂场景需求，值得优先评估 0.6B。下表摘取两方在相同英语测试集上报告的**流式**成绩，用于确定试验优先级。分块、解码、评测实现和精度设置不同，不能推算 Percho 的实际提升。

| 引擎 | 评测所用分块 | LibriSpeech clean WER | LibriSpeech other WER |
|---|---:|---:|---:|
| [X-ASR](https://github.com/Gilgamesh-J/X-ASR#evaluation) | 480 ms | 2.99% | 7.36% |
| [X-ASR](https://github.com/Gilgamesh-J/X-ASR#evaluation) | 960 ms | 2.87% | 6.77% |
| [Qwen3-ASR 0.6B](https://arxiv.org/pdf/2601.21337#page=11) | 2 秒 | 2.54% | 6.27% |
| [Qwen3-ASR 1.7B](https://arxiv.org/pdf/2601.21337#page=11) | 2 秒 | 1.95% | 4.51% |

中文方面，[X-ASR 上游](https://github.com/Gilgamesh-J/X-ASR#evaluation)报告 WenetSpeech Net / Meeting 从 480 ms 的 7.46% / 9.11% 降至 960 ms 的 6.97% / 8.40%。[Qwen3-ASR 报告表 8](https://arxiv.org/pdf/2601.21337#page=11)给出的流式中文指标是 FLEURS-zh，不能直接和 WenetSpeech 对比。若改看**整段识别**，X-ASR 在 WenetSpeech Net / Meeting 为 5.83% / 7.06%，[Qwen3-ASR 0.6B 表 3](https://arxiv.org/pdf/2601.21337#page=8)为 5.97% / 6.88%。两个测试集各有胜负。

有三项部署差异需要计入决策。

- [sherpa-onnx 发布清单](https://github.com/k2-fsa/sherpa-onnx/releases/expanded_assets/asr-models)中的 `sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25.tar.bz2` 经 HTTP HEAD 核对为 878,702,423 字节，约 838 MiB。现用 X-ASR 是 133,895,136 字节，约 128 MiB。下载量相差 6.56 倍，不能据此推算内存倍数。本文的 MB 按十进制计算，MiB 按二进制计算。
- [官方 Python SDK](https://github.com/QwenLM/Qwen3-ASR#streaming-inference)的流式接口依赖 vLLM。[sherpa-onnx 的 Node 示例](https://github.com/k2-fsa/sherpa-onnx/blob/master/nodejs-addon-examples/test_asr_non_streaming_qwen3_asr.js)可在 CPU 上调用 Qwen3-ASR，走的是整段识别接口。直接替换现有流式文件无法保留边说边看的体验。论文的 2 秒是测试配置，实际延迟需要结合后端测量。
- 社区也有 [MLX 4-bit 版](https://huggingface.co/mlx-community/Qwen3-ASR-0.6B-4bit/tree/main)，仅模型权重文件就约 708 MB。这个格式需要不同的推理后端，不能直接加载到当前三平台共用的 sherpa-onnx 路径中。

### 最值得先做的对照

1. **保留流式预览，改善精度**。先比较 480 和 960 ms，记录首次出字、停止后定稿时间和中英文错误率。两包下载体积基本相同。
2. **优先方言、技术词和最终稿**。用 Qwen3-ASR 0.6B INT8 对同一批音频整段转写，加入 “把 Percho 的 IPC 改成 WebSocket，版本升到 1.2.3” 这样的混读句，单独统计专名与数字完整率。若采用二次转写，当前程序需要额外保留本轮音频，并处理两次识别结果的差异和等待时间。尚未在本机跑过 Qwen3-ASR。
3. **优先缩小下载体积**。可关注 [VoxNexus 中文 28M](https://huggingface.co/voxnexusai/VoxNexus-ASR-zh-28M-v1) 和 [英语 24M](https://huggingface.co/voxnexusai/VoxNexus-ASR-en-24M-v1)。两个模型各管一种语言，标注合计约 54 MiB 的是 MNN 压缩包。ONNX 部署需另核体积。其[技术报告](https://arxiv.org/pdf/2612.14803#page=8)给出匹配 960 ms 分块的单语评测，仍需专门测试自动切换语言和同句混读，商用前需核对模型许可与注册要求。

## 朗读

**建议保留 Kokoro v1.1-zh INT8 作为可选的本地语音包。** 它能复用听写的 [sherpa-onnx 运行库](../packages/desktop/src/main/reading/synthesizer.ts)，用两个 CPU 线程朗读中英文。[模型卡](https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh)标明 Apache-2.0 许可，这一版增加了 100 位中文说话人，英语仅保留 3 小时训练数据。[音色表](https://k2-fsa.github.io/sherpa/onnx/tts/all/Chinese-English/kokoro-multi-lang-v1_1.html)里的 103 个声音有 100 个中文、3 个英语女声，[桌面端](local-speech.md#试用)各提供 3 个。

[sherpa-onnx 发布包](https://github.com/k2-fsa/sherpa-onnx/releases/expanded_assets/tts-models)中，同版浮点包约 348 MiB，[INT8 包](../packages/desktop/src/main/reading/pack.ts)约 140 MiB，下载量少约六成。尚无同音色盲听结果能说明量化对音质的影响。[M1 Pro 桌面实测](local-speech.md#本地神经朗读)三次短句试听从点击到开始播放需 3.91 至 4.31 秒，合成进程峰值约 516 MiB。每次重新加载都会增加等待时间。

安装后的 176.4 MB 里，模型文件约 114.3 MB，音色库约 53.8 MB，其余是词表、规则等。[文件清单](../packages/desktop/src/main/reading/pack.ts)中音色库和词典独立于模型文件。继续压低模型位宽也不会让整个安装目录按相同比例缩小。

**技术词漏读应先检查词典。** 本机早期试验中，合成器曾跳过 `API`、`CPU` 和 `GitHub`。语音包的日期、电话和数字规则只处理中文。现在[发音处理](../packages/desktop/src/main/reading/pronunciation.ts)会在英文段落里展开数字和百分号，拆读常见产品名，尝试逐字母拼读词典外的缩写。[测试](../packages/desktop/src/main/reading/service.test.ts)覆盖了 `v3.05` 等文本转换，实际读音仍需试听。使用相同词典时，改用浮点权重也无法补回合成前就被跳过的词。

### 哪些情况值得换

- **希望中英文混读时保持同一个声音**，优先试听 [MeloTTS 中文版](https://huggingface.co/myshell-ai/MeloTTS-Chinese)（MIT）。[中英包](https://github.com/k2-fsa/sherpa-onnx/releases/expanded_assets/tts-models)约 159 MiB，只有一个音色。本机 Node 双线程试跑，MeloTTS 和 Kokoro INT8 单次初始化分别约 3.39 秒和 0.99 秒。数据来自本机未入库的 `.local/speech/tts/{melo,try}.log`，漏词记录见同目录 `preview.log` 和 `extras.log`。此前试听中，Kokoro 的英文发音听起来更自然。这是主观判断，缺少盲听评分。
- **希望减小下载量**，[Supertonic 3](https://huggingface.co/Supertone/supertonic-3) 的 [INT8 包](https://github.com/k2-fsa/sherpa-onnx/releases/expanded_assets/tts-models)约 123 MiB，但官方列出的 31 种语言不含中文，无法单独覆盖双语需求。模型采用 OpenRAIL-M，示例代码采用 MIT。
- **需要北京或四川口音**，可试 [Qwen3-TTS 0.6B CustomVoice](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice)（Apache-2.0）。官方[主权重](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice/blob/main/model.safetensors)和[语音分词器权重](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice/tree/main/speech_tokenizer)合计约 2.49 GB，按原始文件计算。尚无本机 CPU 首段延迟和内存数据。
