# Regional LLLite v4：现状、数据与阶段计划（完整上下文）

日期：2026-11-18。前置文档：`docs/plans/2026-11-15-regional-38b-training.md`（立项与 v1–v3）。
本文是 regional 自训线的**唯一权威现状文档**：历史结论、S1/S2 阶段实验数据、伪影事件教训、
v4 修订计划（G1–G5）全部在此收口。

## 0. 一句话现状

**能力面已证明可行**（位置、尺度均可编码进 LLLite）；**数据面根因已坐实**（条纹 = 平移 + 边缘复制填充引擎，
像素 + 视觉法证见 §5.7），**社区做法已查清**（condition 从干净 in-distribution target 提取，§7）；
v4 换轨为「机械放置造干净 target + 底模自然背景 + 伪影三道防线」（§8）。生产管线与此线完全隔离，placement 仍禁用。

## 1. 背景与目标

- 目标：训练 3.8B（DeltaMix V8，52 层）的 Regional LLLite adapter，输入纯色人形区域图
  （白剪影黑底），把人物硬条件到指定位置与大小；完成后接入单人姿态线 placement 参数面。
- 生产现状：**零改动**。生产 pass 配置（16 步 / denoise 0.25，commit `1c5ee0c`/`a32adea`）
  与本线无关；所有实验权重、数据都在 WSL 训练目录，不进 `~/anima-prod/models` 的生产引用面
  （仅 eval 临时拷贝）。

## 2. 历史轮次（v1–v3）与 E 系列结论

| 轮次 | 数据 | 训练 | 结论 |
|---|---|---|---|
| v1 | 1464 对（control↔target 错位） | 8000 步 loss≈0.136 | 作废（对齐 bug） |
| v2 | 1464 对，rembg(isnet-anime) 从 target 分割 control | 8000 步 loss≈0.134 | 位置控制证伪：condition 剪影 cx std **0.043**（位置近常量）→ shortcut learning，剪影只控姿态/外形 |
| v3 | 5853 对（原 1464 + 同步平移/缩放增广，边缘复制填充） | 12000 步 2h53m loss≈0.101（实测 **2.05 epoch**，旧称 2.7 不符） | E25 全失败面筛查：极端位置走一半、小主体面积膨胀 4–7 倍、角落双轴全败 |

**v3 数据分布实测（2026-11-18 复采，aug-v3-manifest.json）**：

- cx：mean 0.501 std 0.154，range [0.158, 0.833]，p10–p90 [0.293, 0.708]
- cy：std 0.128，range [0.186, 0.799]
- area：mean 0.145 std 0.077，**min 0.060——小于 0.06 的目标零样本**
- 极端 cx（<0.2 或 >0.8）仅 **37 对（0.8%）**；角落组合 334 对

**E25（v3 终权重，14 变体）关键行**：xleft dx+0.161（baseline strength0 为 +0.231）、
xright −0.174、yup dy+0.185、tiny 0.030→gen 0.220（7.3 倍）、corner dx+0.165/dy+0.201、
realc（分布内）dx 0.022、large IoU 0.733、**strength 1.0 无改善（dx 0.148）→ 非欠驱动**。

**E25 的再解读（2026-11-18）**：评估点大多在 v3 训练分布之外（xleft 0.249 < p10 0.293；
tiny 0.030 < min 0.060）。「v3 失败」= 分布外外推 + 极端样本稀少（0.8%）+ 小主体从未覆盖
+ 疑似欠训练（实测 2.05 epoch，社区 Sen-sou 参照 8 epoch）——四个可修变量的合集，不是能力证伪。

## 3. 机制认知（多轮问答收口）

- **RS 分域**：管辖域硬（词的区域绑定 + latent 区域初始化——身份隔离可靠的原因），
  内容位置软（E7 默认墙 ~10 个点；E9 拉满全部旋钮仍不够 → RS 位置拉力已到头且无训练抓手）。
- **LLLite regional**：无管辖域，纯全局注意力残差偏置，最软；但**可训练**，上限未知——
  这就是自训的意义（S1 实测它已把位移完成度做到远超 RS 墙）。
- 真正的位置硬约束只存在于采样外/采样中的机械操作（latent 拼贴、inpaint mask）。
- RS 与 LLLite **机制兼容可链式叠加**（双人线现役结构即 RS 采样器 + ModelPatchLoader；
  regional LLLite + RS 的叠加从未测过，留作 v4 后期验证项）。
- **adapter 只学条件→目标的空间残差偏置**（底模冻结），target 含什么系统性结构就学什么（条纹即此机制）——
  故训练 target 必须落在底模输出分布内、且无系统性伪影（§7.2、§5.8）。
- **硬放置机械操作既用于推理也用于造数据**（bootstrap）：outpaint 扩画布 / latent 拼贴 / inpaint mask
  当老师造干净离中心样本，底模自然填背景；adapter 蒸馏成纯条件软偏置，推理无需脚手架（§7.2）。

## 4. 阶段实验（2026-11-18，S 系列）

训练配置全部同 v3（lr 3e-4 / AdamW8bit / cosine / bf16 / LLLite 结构参数一致），
唯一变量 = 数据；评估统一用 E25 模板 graph（912×1216，仅初采样，seed 424242，
rembg isnet-anime，256 网格归一测量）。

### S1 位置能力 overfit —— ✅ 通过

- 数据：30 对 = 2 种子（0773-3 / 0078-3，原生 area 恰为 0.18 → 纯平移零缩放）× 16 点位
  （九宫格 cx{0.22,0.5,0.78}×cy{0.30,0.5,0.70} + 角点 + 随机点），画缘裁切 ≤35% 入 manifest 真值
- 训练：4000 步（~133 epoch），loss 0.0563
- 结果：**验收门（|dx|,|dy|≤0.05）28/30**；|dx| 中位 0.005 / 最大 0.060；面积 0.181 vs 0.18；
  **基线（strength 0）0/30，|dx| 中位 0.273**——跟随来自条件本身，非先验巧合
- 唯二未过：0773-3 左中两点（IoU 0.60/0.66，生成偏大 0.27–0.29）——姿态难度差异，v4 数据需覆盖
- **结论：位置可编码，无结构上限；v3 失败定罪 = 数据分布 + 训练量**

### S2 尺度能力 overfit —— ✅ 通过（≥0.05）

- 数据：18 对 = 3 种子 × 6 档面积 {0.03, 0.05, 0.08, 0.12, 0.20, 0.40}，cx/cy 钉 0.5
- 训练：4000 步，loss 0.0465
- 结果（ratio = gen_area / cond_area；基线 ratio 全线 0.39–6.2）：

| 档 | LLLite ratio | 判定 |
|---|---|---|
| 0.03 | 0.04 / 1.32 / 0.03（rembg 测量，见下修正） | 过画 2–3 倍（视觉修正后） |
| 0.05 | 0.95 / 1.28 / 1.01 | 2/3 过 |
| 0.08 | 0.97 / 1.02 / 1.11 | 3/3 过 |
| 0.12 | 0.92 / 1.06 / 1.04 | 3/3 过 |
| 0.20 | 1.02 / 1.04 / 1.02 | 3/3 完美 |
| 0.34–0.39 | 0.95 / 1.00 / 1.00 | 3/3 完美 |

- **视觉修正（glm-5.3-flash 目检）**：0.03 档三张全部画了居中人物（目检约 6–9% 面积），
  rembg 的 ≈0.001 是**假阴性**——条纹背景干扰分割。真实行为 = 过画 2–3 倍，与 v3 失败同向但更轻
- **结论：尺度可编码；实用下限定为 0.05；0.03 排除出 v4 范围**

### 放置引擎与清理校准（同日晚）

- **S1+S2 链式注入（AnimaLLLiteApply × 2 串联）放置精度 4/4 近乎完美**：
  (0.20,0.30,a0.05)→(0.20,0.30,a0.054)、(0.80,0.70,a0.12)→(0.80,0.70,a0.122)、
  (0.50,0.50,a0.30)→(0.50,0.50,a0.299)、(0.20,0.70,a0.18)→(0.20,0.71,a0.187)
- **背景重绘（denoise 0.45）破坏放置**：clean 列位置/面积全部漂移（最重 cy 0.70→0.31、
  面积 0.18→0.32）→ 该清理参数不可用

## 5. 伪影事件与教训（v4 数据设计的直接输入）

1. **边缘复制填充的条纹被模型学走**：S1 训练目标平移后空出的边缘是最近邻复制条纹，
   overfit 模型在离中心构图时自己画出条纹（主人目检发现「拉伸条纹」；视觉复核确认：
   轴对齐矩形补丁、取色自邻近场景、无损 PNG 亦存在 → 排除传输伪影；30 格约 12 格中度）。
2. **条纹还会腐蚀测量链**：rembg 在重度条纹背景上漏检小人物（S2 0.03 档假阴性）。
   小主体判定一律以视觉抽检兜底。
3. **模糊填充被否**（主人裁定）：训练「剪影外=模糊」会生成只有人物清晰、四周全糊的图，
   与条纹同构的错，只是更好看。
4. **背景重绘 0.45 破坏放置**（见上）→ 低温档未测。
5. **图-景两通道独立学习**（S1/S2 正面证据）：条纹/模糊背景不污染「人物画多大画在哪」
   的学习与测量——这是能力结论在伪影下仍然成立的原因。
6. **流程教训**：任何新数据方法先出 4–8 张校准图 + 视觉复核，过了才允许批量/训练；
   杀错项目的止损以分钟计（S3 杀于 3 分钟、S2R 杀于 1 分钟）。
7. **条纹根因法证（2026-11-18 像素 + 视觉坐实）**：三张 s1 target 的相邻列完全相同比例——
   右缘恒 **1.000**、底缘 0.93–1.00、中部 0.23–0.33（自然平涂纹理）。自然图绝无 100% 相邻列逐像素相同，
   这是最近邻复制填充的唯一指纹。蒙太奇视觉同步：右缘水平拉伸条、底缘垂直拉伸条，取色自邻近场景。
   **定罪：条纹 = 引擎「平移 + 边缘复制填充」造进 target，模型忠实学走；非训练/结构/欠训问题。**
   连带：数据引擎未持久化（ad-hoc）；分辨率标签不一致（实图 1088×1456 vs 桶名/toml 768×1024，见 §6）。
8. **机械造数据的伪影判据与三道防线**：adapter 学 target 的系统性结构，机械伪影成系统照样被学走（同条纹机制）。
   **判据 = 系统性 vs 随机**：系统性（条件的确定函数，如条纹「离中心→必现复制条」）→ 被学走；
   随机（跨样本形态各异、非位置确定函数）→ 平均成噪声、学不走。风险排序：outpaint 低（残余接缝需测）
   < latent 拼贴/composite 较高（pasted/边界缝可能系统性）< 复制填充极高（已证）。三道防线：
   ① 校准 + 视觉 + 各向异性审计，系统性伪影零容忍；② overfit 探针实证伪影复现（G2，复现=系统性=拒引擎）；
   ③ **masked loss 仅作未实现后备方案**——设想只在人物区算 diffusion loss（loss 乘人物 mask 再平均），但当前训练脚本尚未实现，不能计入本轮安全闭环；若启用，必须先明确 pixel→latent mask 映射、边界膨胀、归一化和全局注意力泄漏，再做独立验证。

## 6. 当前资产清单（全部在 WSL）

```
/home/mhbzhy/anima-regional-train/
  dataset-s1|s2/          S1/S2 训练对（含条纹伪影，仅诊断用）
  manifest-s1|s2.json     每对实测 cx/cy/area 真值
  out-s1/anima_regional_38b_s1.safetensors      位置 overfit 权重（诊断品，不进生产）
  out-s2/anima_regional_38b_s2.safetensors      尺度 overfit 权重（同上）
  logs/eval-s1.json / eval-s2.json              逐条评估指标
  out-s1|s2/montage-*.jpg                       蒙太奇（大小两版）
  out-s2/stretch-*.png 等                       视觉复核样张
~/anima-prod/output/interaction/{s1,s2,cal}/    评估与校准生成图
~/anima-prod/input/cal-*.png                    校准条件图
```

- 评估 graph 模板：ComfyUI history `f52070e6-6a26-4f92-a23e-2826d7a45481`
- 视觉复核通道：glm-5.3-flash 子代理直读本地图片
- QQ 交付通道：图 → base64 → macmini QQ 容器目录 → node WebSocket → NapCat
  ws://127.0.0.1:3001 → 主人私聊（已发：S1 蒙太奇 message_id 2036308091、
  S2 蒙太奇 439159182；大图版已生成本地待发）
- **旧数据引擎与新 G1 引擎要区分**：仓库虽有 `scripts/regional-training/build-dataset.py`、`build-dataset-wsl.py`、
  `gen-runner.py`、`segment-controls.py`，它们是旧的姿态/control 生成路线，依赖 `/tmp/yugang-study` 等外部资产；
  计划中的 outpaint / latent composite / inpaint 新引擎尚未实现，不能把旧脚本当作 G1 实现。
  G1 须将新引擎写成仓库可审查脚本，并记录完整 manifest。
- **分辨率标签不一致**：dataset 桶名 `768x1024`、toml `resolution=[768,1024]`，但磁盘 target 实图
  **1088×1456**（npz 缓存名 `_1088x1456`）；同 3:4 不致条纹，但训练实际被 resize，换算须核清。

## 7. 社区做法对照（2026-11-18 联网检索）

三个高度对口来源（同 Anima 底模、同 Qwen3 0.6B + Qwen Image VAE、同 `anima_train_control_net_lllite.py`）：
Sen-sou（本文引用的那个）、toyxyz 官方系（万对级最优 regional）、kohya 官方 LLLite README。

### 7.1 数据准备铁律

**condition 从一张干净自然的目标图里分割提取，target 永远是干净、落在底模输出分布内的图；
位置/尺度多样性靠多样源池，而非平移增广。** 三来源一致：

- kohya 官方：标准合成法 = 用原模型生成图当 target、处理后当 condition；condition 与 target
  同 basename 自动对齐同尺寸；**random_crop 禁用**（破坏对齐）；target 画风若异于底模，
  adapter 须连画风一起学，LLLite 容量小不适合。
- Sen-sou：580 对，逐张手工 mask 从真实图分割。
- toyxyz booruregion_10k：10240 对 = 3905 真实 danbooru(highres) + 6335 Anima 生成图；
  instance segmentation 提取 RGB 实例色图（6px 膨胀 + 边缘精修 + 小孔填充）；caption 原样保留；
  held-out 按 related-source 组隔离（10000/120/120）；人工 error checklist 剔 95 错（~2.4%）。

**v2/v3 岔路再解读**：v2 方法（rembg 从 target 分割）本对，失败（cx std 0.043）= 源池中心偏置；
v3 用平移 + 复制填充修多样性，反引入条纹（§5.7）。社区修法 = 换多样源池、保持干净分割法。

### 7.2 adapter 的数据要求本质（不是「高质量」，是「in-distribution」）

adapter 只学条件→目标的空间残差偏置（底模冻结），**target 含什么系统性结构就学什么**（条纹即此机制）。
所以要求不是策展级自然图，而是「落在冻结底模输出分布内的干净图」。最便宜满足法 = **底模自生成 target**
（kohya 合成法）：让 Anima 3.8B 生成多样构图 → 自动分割提取 condition，零条纹、完美对齐、天然 in-distribution。
规模可小：Sen-sou 580 对 8 epoch 即 work（社区实测 2 角色很好）；单角色 placement 匹配一个底模不需 10k。

**中心偏置 bootstrap**：底模自由生成到不了离中心（E7 拉力 ~10 点）。解法 = 解耦「放置」与「背景生成」：
机械几何负责「偏」（outpaint 扩画布 / latent 拼贴 / inpaint mask / applyPlacement 偏移 / 宽图非对称裁切），
底模只负责「自然填满背景」（与位置无关、它擅长）。机械硬放置当老师造干净离中心样本 → adapter 蒸馏成
纯条件软偏置，推理无需脚手架。§3 早已认定硬放置是机械操作——把它用在造数据上。真值一律 rembg 实测，不认 nominal。

### 7.3 训练配方对照

| 项 | toyxyz 4335（10k） | Sen-sou（580） | 本线 v3/S1 |
|---|---|---|---|
| steps/epoch | 4335 步（~3–4 ep） | 9280 步 / 8 ep | 12000 步 / 2.05 ep |
| lr | 1e-4 | 3e-4 | 3e-4 |
| scheduler | constant_with_warmup | constant | cosine |
| bucket | 1024² | true，64–1536 | false，仅 768×1024(3:4) |
| caption_dropout | — | 0.15 | 0 |
| flow shift | shift 3.0 | shift 3.0 | 待核 |
| cond_emb/cond_dim | 64/128 | 32/64 | 64/128 |
| target_layers | q_pre,kv_pre | self_attn_qkv | self_attn_qkv |
| final loss | 0.0786（明言 loss≠质量） | — | v3 0.101 / S1 0.056 |
| 推理 end | — | 推荐 0.45 | eval 0.7 |

要点：结构容量（64/128）已对齐 toyxyz，不是瓶颈；bucket=true 是社区多比例标准做法（本线 false 仅 3:4，
生产七比例泛化无保障）；caption_dropout 0.15 防 caption 过拟合；toyxyz 用更保守 lr 1e-4 + constant_with_warmup；
**loss 不当质量门**（toyxyz JSON 明言 `loss_does_not_establish_generation_quality:true`）；推理 end 社区推荐 0.45。
以上是候选配置，不是当前已落地配置；实际切换前必须更新 `scripts/regional-training/train.sh`/`train.toml`，做 smoke/A-B 并记录真实 bucket、resize、flow-shift 和 step time。

### 7.4 conditioning 形态与管辖域

社区主流 RGB 实例色图（toyxyz 黑底随机色 / Sen-sou 白底彩色），**多角色必须不同纯色区分实例**
（toyxyz 明言非黑白 mask inpainting）。本线白剪影黑底二值 mask 单角色够用（S1/S2 已证），双人扩展需 RGB 实例色。
**LLLite 不自动绑定 prompt→区域**（需空间提示词 + Attention Couple/Forge Couple），印证 §3「无管辖域」。

### 7.5 引用

- Sen-sou：https://huggingface.co/Sen-sou/Anima-LLLite-Regional-Controlnet
- toyxyz：https://huggingface.co/toyxyz/Anima_ControlNet-LLLite
- booruregion_10k：https://huggingface.co/datasets/toyxyz/booruregion_10k
- kohya LLLite README：https://github.com/gwhitez/sd-scripts_colab/blob/main/docs/train_lllite_README.md
- 社区反馈：https://huggingface.co/circlestone-labs/Anima/discussions/193

## 8. v4 计划（G1–G5，2026-11-18 修订）

修订依据：§5.7 条纹法证 + §7 社区对照。核心换轨：数据引擎从「平移 + 复制填充」改为
「机械放置造干净 target + 底模自然背景」，并加伪影三道防线（§5.8）。
**训练一律走微步快跑探针阶梯（§8.1）：小步探方向/伪影、及时总结调向，方向对再投全量。**

| 门 | 内容 | 成本 | 验收 / 杀线 |
|---|---|---|---|
| G1 数据引擎（换轨） | 主路 a 非对称 outpaint（居中人物原图→扩画布→底模 inpaint 自然延伸→人物偏位，零条纹、任意极端位、白送尺度多样性）；对照 b 采样中机械硬放置（latent 拼贴/inpaint mask/applyPlacement 偏移/RS 粗区域）；c 宽幅自然图非对称裁切（零 GPU 补大主体）。**新引擎必须持久化为可审查脚本**，不能把旧姿态/control 脚本冒充 G1；manifest 固定 source/target/condition、原始与最终人物 mask、group_id、变换矩阵、seed、分辨率、采样参数和文件 hash。人物区不得被背景 inpaint 重绘；最终 target/condition 必须以实际 mask 做 IoU、质心误差、面积比验收。核分辨率标签（实图 1088×1456 vs 桶名/toml 768×1024）。真值 rembg 实测不认 nominal。伪影保障见 §5.8 | 每轮 ~10 分钟 8 张 + 视觉复核；8 张仅作 smoke，路线放行还须覆盖至少 3 个 seed × 位置/面积矩阵 | 条纹/模糊/人物完整性/接缝四查 + 各向异性审计（阈值先标定）+ **微步探针 R1（§8.1）输出无系统性伪影且方向对**才量产；a 不过试 b/c；**全不过 → v4 终止，placement 维持 RS 弱引导** |
| G2 正交 + 引擎验证 + 伪影实证 | 引擎造 30–36 对角落×大小（**多种子/点位**，disambiguate 姿态难度 vs 位置偏置）→ **微步阶梯 300→1000→4000 步（§8.1），每档同面板复测** → 终复测。大面积×角落裁切认实测真值或限制角落大面积（S3 实证） | ~1.5h | \|dx\|,\|dy\|≤0.05；位置×尺度不互扰；引擎数据可训；**overfit 输出目检无条纹/接缝/pasted look 复现**（复现系统性伪影 → 回 G1；masked loss 尚未实现，不能作为当前补救） |
| G3 数据量产 + 审计 | **目标 N=3000–4000 对**（不是“几百–低千”；兼顾 G4 ≥6ep 与 4–6h）。配额：cx/cy 5×5 每格≥3%；面积 0.05–0.45 分桶（0.05–0.08 占15%）；角落≥5%；**新增联合尾部配额：极端位置×小面积(≤0.08)≥2%**（v3 教训：边际够但联合尾部空）。多样性来自机械放置布局非平移。**开 enable_bucket**（覆盖生产七比例）。审计：人工 error checklist（参照 ~2.4%）+ **held-out 按源组隔离** + 各向异性（已标定）+ 视觉抽检，条纹/模糊/接缝零容忍；对齐 p90<0.02；**area<0.08 一律 rembg+视觉双确认** | GPU 4–6h + 30min | 审计全绿才训 |
| G4 训练 + 检查点门 | 配方候选对齐社区：lr 1e-4 + constant_with_warmup、caption_dropout 0.15、bucket true、flow shift 3.0（结构 64/128 不动）；先 smoke/A-B 核实实际生效和步时，不能直接套社区参数。batch=1 时训练步数按 **`steps = 6 × ceil(N / batch_size)`** 计算：N=3000→18000 步、约4.3h；N=4000→24000 步、约5.8h。**先按 §8.1 的 R1/R2（约300/1000步）方向门（方向对+无系统性伪影才续跑）**，全量 R3 再在 2k/4k checkpoint 记录趋势，不另设一套重复探针判据（**基线=同评估点 strength0 的 \|dx\|,\|dy\| 中位改善**）；4k 步跟随不升停。终验用 **held-out 源组（与训练 manifest 不相交）**：manifest 必须记录 `group_id`，按原始源图/角色/姿态族/生成 seed 的关联组切分，同组不得跨 train/probe/test；分布内 \|dx\|,\|dy\|≤0.04、极端≤0.08、小主体 ratio≤1.5 且 IoU≥0.4（area<0.08 视觉兜底）。**loss 不当质量门**。推理 end_percent 测 0.45 vs 0.7 对照；保存完整训练配置、底模/数据 manifest hash、各 checkpoint hash，按 held-out 指标选择 best checkpoint，同时保留 final checkpoint | 4–6h | **画质铁门：同 seed 对照现生产，N seeds×M scenes+盲评协议，LoRA 身份/虚化/背景干净度零回归 + 主人目检签字** |
| G5 生产接线 | 单人姿态线 placement 参数面。**现 applyPlacement 是机械偏移脚手架，换 adapter 剪影条件需新增 LoadImage(condition)+AnimaLLLiteApply+ModelPatchLoader 并从 placement 枚举生成剪影图——是新工作非即插即用**。单角色二值剪影可行；双人需 RGB 实例色+空间提示。新增接线必须有独立 feature flag、独立模型路径和旧拓扑回归测试；RS+LLLite 叠加留后期（现单人线普通 KSampler，评估图拓扑与生产一致，§3 正确）+ TOOL.md + 测试 + 部署 | ~2–3h | npm test 全绿 + 主人验收 |

### 8.1 微步快跑探针阶梯（cross-cutting，G1/G2/G4 共用）

主人裁定（2026-11-18）：训练分小量阶段性跑，步数少效果差是预期，但足以提前发现错误
（条纹被学走、人物偏移、远近/尺度关系），小步快跑、及时总结调向，不必跑几千步才验证。

**固定探针面板 P**：8–12 点，跨 中心/极端/角落 × 小(0.05–0.08)/中(0.12–0.20)/大(0.30+)，
固定 seed、固定 strength 0.8、rembg+视觉测量，**与同一面板的 strength0 基线对照**。R1/R2 训练对与 P 完全不相交；另留至少一组未见 seed/姿态的 probe，避免把小集合记忆误判为泛化。每档评估同一面板，趋势可比。

**阶梯（任何新引擎/配方/数据批先走，再投全量）**：

| 档 | 步数 | 成本(@0.87s/step) | 看什么 | 判据 |
|---|---|---|---|---|
| R0 数据校准 | 0（pre-train） | 4–8 图视觉 | 数据本身条纹/模糊/接缝 | 已有规程，过才进 R1 |
| R1 微 overfit | ~300 步（12–30 对独立训练集；P 不在训练集） | ~4–5min+eval | **方向**：P 上 dx、dy、area/IoU 相对各自 strength0 基线的改善；**伪影**：输出有无条件相关系统性条带 | 至少 2/3 个核心指标出现同向改善、未见 probe 不出现反向灾难、且无系统性伪影→R2；无方向或复现系统性伪影→杀/修。S1 的 0.273 仅作参考，不作新数据的硬门 |
| R2 续探 | ~1000 步 | ~15min+eval | P 与未见 probe 的趋势是否继续改善（\|dx\|/\|dy\| 续降、area/IoU 向目标靠近）+ 伪影不现 | 改善→R3；停滞/伪影→杀/调 |
| R3 全量 | 按 `6 × ceil(N / batch_size)` + 密检查点 | 4–6h（需 smoke 后实测） | 每 500–1000 步同面板 eval；2k/4k 只记录趋势，最终按 held-out 终验接受门 | 见 G4 |

**关键区分（防误杀/误放）**：微步门（R1/R2）= **方向/伪影杀线，非接受门**。少步=欠训=效果差是预期；
≤0.04/≤0.05/ratio≤1.5 等接受门只在 R3 终验生效。**不得因 300 步未达 ≤0.05 误杀方向对但欠训的跑。**

- **方向判据量化**：S1 的基线 \|dx\| 中位 0.273 只作历史参照；新批次必须先在固定 P 上重新测 strength0 基线。
  R1 不要求达到最终误差，而要求 dx、dy、area/IoU 中至少 2/3 个指标相对自身基线同向改善，且未见 probe 不发生灾难性反向；R2 继续改善才放行 R3。看训练集外的面板趋势，不赌单点，也不把 300 步欠训误判为失败。
- **伪影判据**：用 §5.8 系统性 vs 随机——条件相关系统性条带 = 被学走 = 杀；早期随机噪声 = 再等几步。
  干净数据本不该有系统性条纹，R1 即应暴露引擎残余伪影。
- **成本**：R1+R2 ≈ 20–30min（含 eval），相对全量 4–6h 是廉价保险——任何新方向先花 20 分钟探方向，
  再决定是否投 4–6h。微 overfit 用独立短跑（max_train_steps=300/1000，终权重即探针权重），
  与 R3 全量跑的密检查点（save_every_n_steps 调小）互补：前者探方向/伪影，后者盯泛化漂移。R3 每个保存点必须关联 step、配置 hash、数据 manifest hash；失败时回到最近一个通过微步门的 checkpoint，不以最后权重冒充 best。

范围裁定：v4 **不含 0.03 极小主体**（S2 定界）；极小主体若未来需要，走 latent 拼贴另议。

注：v3 实测 **2.05 epoch**（12000/5853，train-v3.log），旧称 2.7 不符；G4 边际价值在尾部
（v3 realc dx 0.022 已近分布内门 ≤0.04）。AGENTS.md「单人线接回 RS、node11 换 RSMultiCharacterSampler」
一段与当前模板/comfy.ts 不符（单人 RS=0、RS 只留双人线），过期，提请主人核对。

### 8.2 G1 换轨执行记录（2026-11-19，RGB 锚定定版）

G1 主路 a（非对称 outpaint）实测存在人物边界拼接痕迹，主人否定，**废弃**；
纯 mask 几何放置 + inpaint（无 RGB 锚定）也证死：Anima 冻结底模中心先验太强，
非中心 mask 不出人（两种 conditioning 接法均复现）。定版路线为 **RGB 人物锚定 + 局部 inpaint**：

1. 干净人物源：768×1024 竖幅直出全身留白图，rembg 同源 mask，bbox 触边即拒
   （`g1-clean-source-r1`：6201/6202/6203/6205/6206 过闸）。
2. 干净背景：rembg 前景占比 ≤0.004 硬闸（`g1-clean-background-r0`：仅 6302–6305 无人过闸，
   12 候选 8 张含人物全拒——背景必须逐张机械审计，prompt 写 no people 不等于无人）。
3. RGB 与 mask 同步等比缩放几何放置 → init + 完整 canvas mask；机械贴图只作 init 不作 target。
4. mask 外扩 32px 局部 inpaint（denoise 0.35）融合边缘 → target；整图不重绘。
5. target 重新 rembg 分割硬闸：中心偏差 ≤0.06、面积比 0.6–1.6、IoU ≥0.5、不触画布边、
   第二连通组件 ≤20%（防双人）。

验收记录：pilot-r1 4 位置全出人；pilot-r2 8 张（修正两张背景残留人物后）自动审计全绿，
主人目检通过（QQ 2142404433）；pilot-r3 15 张自动审计全绿（QQ 1730016022），但布局只取了
子集漏 left-top/right-bottom——正式布局表已固定四角+四边+中心大/小 10 种全覆盖。

正式引擎：`scripts/regional-training/build-rgb-anchor-dataset.py`（build/audit 两子命令）+
`g1-mask-inpaint-runner.py`（支持 init_image）。三画布比例（1024²/832×1216/1216×832），
group_id=人物源 id，holdout 源（缺省 6203）只产评估对；manifest 记录全部 SHA-256/几何/seed。
首批量产 `g1-dataset-r0`：64 生成 / 59 过审（5 张触边剔除，集中在横画布）/ 55 训练对 + 4 holdout。

**R1′（300 步，g1-r1c，2026-11-19）**：holdout 面板 adapter vs 基线：
med\|dx\| 0.1699 vs 0.1701（持平）、med\|dy\| 0.1223 vs 0.1298、面积比 2.99 vs 4.38、IoU 0.087 vs 0.061。
4 个不同 condition 下 adapter 输出几乎相同（居中、面积≈0.10）——300 步 / 5.5 epoch 只学到全局缩小先验，
位置跟随未现；属「方向对但欠训」（R1b 当年 16 对×19 epoch，本批 55 对×5.5 epoch，不可直接比）。
**伪影门通过：无红环无条纹，R2 头部红环未复现**（支持红环来自旧引擎数据的归因）。
按 §8.1 续跑 R2′（1000 步，g1-r2c）；若 1000 步仍条件无关，回查 nominal mask↔target 对齐质量与 bucket 配置。
评估脚本 `eval-g1.py` + `eval-graph.json`（latent 随 condition 尺寸，避免方形剪影被拉变形）。

**R2′（1000 步，g1-r2c，19 epoch，loss 0.115 < 无条件地板 0.136）**：holdout 面板 adapter
med\|dx\| 0.1671 / \|dy\| 0.1089 / 面积比 3.24 / IoU 0.0965 vs 基线同。仍条件无关：
角落（left-top cx0.16 / right-bottom cx0.84）IoU=0，center-large IoU 0.668 可用，center-small IoU 0.193。
蒙太奇干净无红环无条纹（QQ 见 r2c-probe-panel）。

**关键诊断（2026-11-19，澄清历史误判）**：
- 推理节点契约核对正确（`lllite_remap_anima.py` 的 cond HW=latent×8 像素空间、[0,1]→[-1,1] bicubic，
  与训练 `control_net_lllite_anima.py` 断言一致）；masked loss 未启用（非塌缩因）；数据加载 3 bucket
  mean ar error 0、cond==original_size 对齐通过——排除错配/加载/loss 三类 bug。
- **旧探针面板不具代表性**：新权重 r2c 在旧 R1b/R2 面板上 med\|dx\| 0.0211 / IoU 0.449 确实跟随，
  但该面板 cond_cx 0.426–0.555 / cy 0.44–0.57 / area 0.218–0.447 **全是中心大图，无角落无小图**。
  历史 R1b/R2 的漂亮数字（dx 0.0115）从未验证角落跟随——「方向门通过」当年只在简单中心面板上成立。
- **结论**：权重未塌缩，中心/大图跟随有效；极端角落+小图是真实能力缺口。最可能原因
  `end_percent=0.7` 让 adapter 采样 70% 后停手、末 30% 底模把人拉回中心（角落尤其致命）；
  其次 55 对 / 4 身份不足以泛化角落到 held-out 第 5 人。
- **下一步**：先做便宜推理侧验证（strength 1.0 + end_percent 1.0，eval-g1.py 已加 --end-percent flag），
  区分「推理设置太弱」vs「需更多数据」；角落泛化的真实检验仍是 G3 量产（N3000–4000）+ G4 全量。
  **验收门修订**：固定探针面板 P 必须含角落（cx≤0.2/≥0.8）与小图（area≤0.08），不得只用中心大图面板
  宣称方向门通过；G4 终验的极端 ≤0.08 门以角落实测为准。

**强设置验证（strength 1.0 + end_percent 1.0，g1-r2c-strong）**：角落仍全败——
left-top（cond cx0.16）adapter cx0.50/IoU0、right-bottom（cond cx0.84）adapter cx0.50/IoU0；
center-large IoU0.671、center-small 0.215。**排除「推理设置太弱」**：无论条件多强，adapter 在角落
都输出 cx≈0.50，1000 步/55 对/19 epoch 根本没学会角落放置（只学尺度调制+中心跟随）。

**G2 角落 overfit 探针（g1-corner-overfit，进行中）**：投入 G3 十小时量产前必须先确认新干净引擎的
角落数据可被学会。现有角落训练对质量很高（left-top audit cx0.159/IoU0.948、right-top cx0.845/IoU0.846），
数据质量不是问题。取 2 身份（6205/6202）×4 角×3 画布 = 11 对干净角落对，4000 步 overfit（≈133 epoch，
对齐 S1 当年 133 epoch），在同面板复测：若 overfit 能干净复现角落（\|dx\|≤0.05、无伪影）→ 引擎角落数据可学，
G3 规模泛化有据；若 overfit 仍塌缩→结构/数据问题，先修再量产。这是 §8.1 微步哲学：不赌十小时，先花一小时验可学性。

### 8.3 角落失败根因定罪：主体尺寸（2026-11-20，决定性三组对照）

小角落 overfit（g1-corner-overfit，11 对、area≈0.03、4000 步≈364 epoch）训练 loss 降到 0.044
（teacher-forcing 已记住训练对），**但 from-noise 推理复现失败**：标准设置 med\|dx\| 0.341≈base、IoU 0；
full(1.0/1.0) 面积比塌到 0.018（空场景/极小人）；cfg1.0 人物恢复但仍居中。目检 adapter 在「抑制/缩小人物」
而非「移到角落」。低 loss + 生成失败 = teacher-forcing→from-noise 鸿沟，特定于小主体数据。

**推理侧全排除**：eval-g1.py 加 --end-percent/--cfg；强设置(1.0/1.0)角落仍败；训练/推理 cond 预处理逐行核对
一致（像素空间×8、[-1,1]、stride16→token）；CFG 抵消假设被否（旧 S1 图同 cfg4.5 且成功）。

**已知良好对照（S1 control）**：S1 权重在**相同 eval-graph.json**(cfg4.5/str0.8/end0.7) 大主体角落
med\|dx\| 0.0066 / IoU **0.8865**（base IoU 0.0245）→ 证明 eval 图/ComfyUI 节点/CFG/end/strength 全部正确，
新权重失败只能是数据问题。

**尺寸隔离实验（g1-large-corner）**：同一新引擎（nominal mask + 多比例 1024²/832×1216）造**大主体**角落
16 对（area 0.094/0.137），audit 14/16 合格，4000 步 overfit → med\|dx\| **0.0041** / \|dy\| 0.0224 /
面积比 1.0345 / IoU **0.786**（base IoU 0）。cond|adapter|base 蒙太奇目检 adapter 精确落在剪影角落、无红环无条纹
（QQ 1922947280）。**唯一变量是主体尺寸**（0.03→0.09–0.14），condition 来源与多比例保持不变且现在工作。

| 实验 | 引擎/condition | 面积 | adapter IoU | 结论 |
|---|---|---|---|---|
| 小角落 overfit | 新/nominal+多比例 | 0.03 | 0 | 失败 |
| 大角落 overfit | 新/nominal+多比例 | 0.09–0.14 | 0.786 | 成功 |
| S1 对照 | 旧/rembg-of-target+单比例 | 0.17 | 0.886 | 成功 |

**定罪结论**：LLLite 角落/位置控制的能力边界在**主体尺寸**。大剪影的位置信号足以从噪声驱动放置；
小剪影（≈0.03）信号压不过底模中心先验。这是架构/信号强度极限，**不是数据量问题**（小角落 364 epoch
记住训练对仍无法复现，G3 加量修不了 memorization 失败）。nominal mask 与多比例被证明无罪。

**中主体边界探针（g1-medium-corner，area≈0.05，8 对、3000 步）**：adapter med\|dx\| **0.0016** /
\|dy\| 0.0027 / 面积比 1.0495 / IoU **0.852**（base IoU 0）→ **0.05 角落可控**。尺寸下限标定：
0.03 败 / 0.05 成 / 0.09–0.14 成 / 0.17 成，可控下限≈0.05，与 S2 尺度结论（≥0.05）一致。
**原 G3 配额 area 0.05–0.45 本就正确**；早前 r2c 角落失败系混入 <0.05 不可学样本毒化分布。

**对 G3/G5 的约束**：① 可控尺寸下限≈0.05 已标定；G3 配额主体尺寸集中在 0.05–0.45，<0.05 极端角落不作为验收硬门。
② 小主体位置控制列为独立架构研究轨（候选：cond 分辨率/cond_emb 容量/把 mask 注入 latent 旁路/更强条件注入层），
不阻塞中–大主体的 G3→G4→G5 主线。③ G5 生产 placement 参数面须带最小尺寸护栏，低于下限回退中心构图或拒绝。

### 8.4 主人裁定：改自然落地构图（2026-11-20）

主人目检大角落 trio 蒙太奇（adapter 列=训练后成品）指出：机械贴角（尤其顶部）造出「人站天花板/柜顶」
的反自然目标；**正常构图不可能出现人站天花板**。定罪：旧「四角/顶部」布局表本身是错误的目标分布——
底模自然先验（人落地、近中下）天然抗拒反自然目标，故「角落」既难学又不自然，此前角落失败部分源于此。

**新目标分布 = 自然落地构图**：控制轴为水平位置（左/中/右 cx≈0.2/0.5/0.8）× 距离尺度（近/中/远），
垂直方向由落地关系决定（脚踩地面，cy 随尺度：近 0.575/中 0.55/远 0.50），不再独立控制 cy 到顶部。
`build-rgb-anchor-dataset.py` LAYOUTS 已换为 9 个自然布局（left/center/right × near/mid/far，
near h0.75 / mid h0.55 / far h0.40，far area≥0.05 守住可控下限）。holdout 布局同步换自然名。

**验收门修订**：固定探针面板 P 与 G4 终验一律用自然落地构图（水平×尺度），不再以「顶部角落」作为验收点；
位置控制验收 = 水平 cx 跟随 + 尺度跟随 + 落地自然（脚踩地、无悬空）。自然构图与底模先验同向，
预期比反自然贴角更易学与泛化。泛化探针 g1-natural-r0（108 train+5 holdout）进行中。

### 8.5 主人裁定：condition 用粗粒度落地 bbox，不用高精度剪影（2026-11-20）

主人指出：若推理仍需高精度剪影则无意义——**一个站姿剪影绑定一种姿态/构图，无法适配多种自然构图**。
定版 conditioning 设计：**condition = 人物落地 bbox 的实心矩形**（只编码「在哪+多大」），姿态/构图交给底模
自由生成；adapter 学「在落地区域里画一个自然的人」。一个矩形 hint 适配任意姿态/构图，生产可用。
细节人形剪影版仅作对照诊断，不作主路线。inpaint 融边缘仍用细节 mask（与训练 condition 解耦）。
G5 接线简化为「按 placement 画矩形 + LoadImage(condition)+AnimaLLLiteApply」，无需造姿态剪影。
验收：水平 cx 跟随 + 尺度跟随 + 落地自然 + 姿态多样性（同一 bbox 不同 seed 应出不同自然姿态）。

### 8.6 暂停训练、方向归档（2026-11-20 主人裁定）

主人裁定暂停 GPU 训练，仅记录方向。以下为恢复时的完整依据，不含占位。

**社区基准（照猫画虎对象）**：Sen-sou/Anima-LLLite-Regional-Controlnet（2B，HF/Civitai）。
- condition = **白底 + 纯色区域**（对 target rembg 出实际人物区域；多区域用不同纯色，无固定调色板），非黑底细节剪影。
- 数据 = **真实自然动漫图**（580 对）+ 区域 mask + tagger caption（wd-eva02-large）；构图/姿态天然多样。
- 配方：cond_emb_dim32 / lllite_cond_dim64 / mlp64 / resblocks4 / aspp / target self_attn_qkv；
  lr3e-4 **constant**（`--lr_warmup_steps` 必须 0，否则 ValueError）；caption_dropout0.15；
  timestep_sampling shift + discrete_flow_shift3.0；enable_bucket bucket_reso_steps16；~8ep、batch4。
  推理 **end_percent0.45**（subject 泄漏再提 strength）。
- 官方局限：close-up 训练多 → **远处/小主体不严格跟随 mask**＝我们尺寸下限≈0.05 的固有特性，非 bug。

**职责分解**：regional adapter 只管**位置+尺度**；**姿态**归 prompt 或独立 pose 条件（openpose/3dpose 骨架，
旧 pose 谱系），需要时与 regional 叠加，不塞进 regional。故训练无需继承任何特定姿态。

**数据路线否决记录（均经实测/推理证伪）**：
- 机械贴角（顶部）→「人站天花板」反自然，底模先验抗拒 → 废；改自然落地（水平×尺度，§8.4）。
- 细节人形剪影 → 绑定姿态、推理需逐构图造剪影、站姿剪影不适配多构图 → 废；改粗区域（§8.5）。
- Qwen-Image 出图直接当 target → 风格漂移（kohya：target 画风异于底模，LLLite 容量小不适合）→ 废。
- Qwen→Anima 全局 img2img 重绘 → 中心先验把人拉回中心 → 废。
- Qwen 姿态 + 区域局部重绘 → 丢姿态 / 提 denoise 换画风崩姿态 → 废。
- **结论**：真实 booru 动漫图（自带 tags、姿态/构图多样、画风在 Anima 分布内）+ rembg 区域 mask
  ＝最贴合 Sen-sou 的**自动化**数据源，无人工、无 Qwen、无风格漂移、无需姿态转移。

**已验证资产（恢复可直接用）**：
- 引擎 `build-rgb-anchor-dataset.py` + `g1-mask-inpaint-runner.py`：产 Anima 画风+位置保留的自然落地 target。
- 尺寸下限≈0.05（0.03 败/0.05 成/0.09–0.17 成）；自然构图布局表 9 项。
- 白底红区域 condition 已生成：`g1-natural-r0/dataset-region`（27 对）+ eval-manifest-region。
- `train-sensou.sh` 已备（warmup 已修 0），未跑。

**恢复步骤**：① 确认 booru 可达/许可，自动下载 ~580 张 varied 图+tags，rembg 白底区域；
② `train-sensou.sh` 训 3.8B ~8ep；③ eval end0.45 自然构图 held-out（水平/尺度跟随+落地自然+风格不偏）；
④ 过门再 G5 接线（按 placement 画矩形 + LoadImage(condition)+AnimaLLLiteApply，独立 flag/路径/回归测试）。

## 9. 生产隔离与回滚声明

- G4 之前不碰任何生产文件；实验权重永不直接上生产引用路径
- 任何阶段失败即停，损失封顶在当阶段 GPU 时间
- 生产回滚点：`a32adea`（pass 16 步 / denoise 0.25），与 regional 线无耦合

## 10. 过程规程（本轮起生效）

1. 新方法 = 校准图先行（4–8 张）+ glm-5.3-flash 视觉复核，通过才批量
2. 机械造数据按 §5.8 伪影系统性判据验收：校准审计 + overfit 探针验伪影复现；masked loss 当前未实现，只能作为后备设计，不计入本轮安全闭环
3. 阶段产物一律视为诊断品；生产接入是独立门，需主人明确验收
4. held-out 按 `group_id` 分组隔离，原始源图/角色/姿态族/seed 关联样本不得跨 train/probe/test
5. 每阶段产物（蒙太奇/指标/权重 hash）落 WSL 固定路径并记入本文
6. 数据引擎必须持久化为可审查脚本，禁止 ad-hoc 不可复现造数据
7. 每个 checkpoint 关联 step、配置 hash、manifest hash；best 与 final 分开保存，失败回到最近通过微步门的 checkpoint
8. 止损随时可用：杀项目成本按分钟计，不设沉没成本论
9. **微步快跑**：任何新引擎/配方/数据批先走 §8.1 探针阶梯（R1~300 / R2~1000 步探方向/伪影），
   方向对再投全量；每档总结问题、调整方向。微步门是方向/伪影杀线，非接受门（防误杀欠训跑）
