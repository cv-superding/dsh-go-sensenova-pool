# dsh-go-sensenova-pool

把一大串 OpenAI 兼容 API Key 组成池子，本地起一个网关替 DSH 发请求：**限流、失效、额度用完时自动换 Key**，模型回复不断连。

为 dsh-go 做了原生面板：在「全部功能」或对话详情页的「插件」页签里打开，能看池子状态、导入 Key 文件、手动重新加载。

插件启动时会把「商汤 Key 池」渠道自动写进引擎的模型配置：在 `设置 › 模型 › 自定义` 里能看到它和 6 个模型，打开它可以直接改 Key/模型。已有同名渠道时插件不会覆盖你改过的配置。

> 默认适配商汤 SenseTime（`https://token.sensenova.cn/v1`），上游地址和兜底模型都可通过环境变量改，任何 OpenAI 兼容服务都能用。

## 安装

**从 GitHub 安装**（目前推荐，尚未发布到 npm）：

```sh
git clone https://github.com/cv-superding/dsh-go-sensenova-pool.git
dsh plugin --profile web add "$PWD/dsh-go-sensenova-pool"
```

发布到 npm 后也可以：

```sh
dsh plugin --profile web add dsh-go-sensenova-pool
```

装完在 App 的「引擎」页重启一次引擎，让引擎侧插件和模型路由生效。数据目录默认 `~/.dsh/sensenova-pool/`，与插件代码目录分开，升级插件不会丢 Key。

## 准备 Key

数据目录默认 `~/.dsh/sensenova-pool/`（首次启动自动创建，权限 700）。

两种方式任选：

1. 把 Key 一行一个写进 `~/.dsh/sensenova-pool/keys.txt`，`#` 开头是注释。
2. 在 App 里打开「商汤 Key 池」面板 → **导入 Key 文件**，选本地 txt。App 只把文件内容交给当前主机，不读你的其他文件。

重启后插件会自动在 `设置 › 模型 › 自定义` 里创建「商汤 Key 池」渠道（基址 `http://127.0.0.1:8791/v1`，Key 引用 `SENSENOVA_POOL_TOKEN`），没有自动出现时可以手动点「添加渠道」：
协议 OpenAI 兼容，地址 `http://127.0.0.1:8791/v1`，API Key 填 `~/.dsh/sensenova-pool/token.txt` 里的内容。

**「快速操控」里选模型**：dsh-go 的快速操控只列出 App 本机安全存储里有 Key 的渠道，引擎里自动配置的 Key 它看不到。在「商汤 Key 池」面板点「复制网关 Key」，再到 `设置 › 模型 › 自定义 › 商汤 Key 池` 的 API Key 里粘贴保存一次即可（值就是 `~/.dsh/sensenova-pool/token.txt`）。

> 注意别贴到 `官方 › DeepSeek` 的 API Key 里——那是 DeepSeek 官方渠道，不是这个池子。

然后在「选择模型」里选 **商汤 Key 池** 分组下的模型，目前提供：

- DeepSeek Flash（默认）
- SenseNova 6.9 Flash
- SenseNova 6.8 Flash
- SenseNova 6.8 Flash Lite
- GLM-5.3
- Kimi K3

每个模型都支持 不思考 / 低 / 中 / 高 / 最高 五档思考深度。

## 换 Key 规则

| 上游返回 | 处理 |
| --- | --- |
| 401 / 403 认证失败 | 移到队列**末尾**（不删除、不拉黑） |
| 402 需要付费 | 移到队列末尾 |
| 429 额度耗尽（`entitlement exhausted`） | 移到队列末尾 |
| 429 临时限流（`tpm/rpm`、`rate limit`） | 冷却 30s 起、按次数翻倍，换下一个 Key |
| 5xx 服务器错误 | 冷却 20s，换下一个 Key |
| 网络错误（fetch failed、超时） | 不消耗尝试次数；第 3 次起退避 1s→2s→4s→8s（最高 8s），总等待不超过 90s 预算 |
| 400 模型问题 | 换兜底模型 |

排队顺序：没用过的新 Key 优先 → 健康 Key 轮询 → 好 Key 都在冷却时**先等冷却** → 实在没得等才用队尾。队尾的 Key 哪天恢复了会自动回到前面。

## 配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `SENSENOVA_POOL_PORT` | `8791` | 网关端口（只绑 127.0.0.1） |
| `SENSENOVA_POOL_UPSTREAM` | `https://token.sensenova.cn/v1` | 上游 OpenAI 兼容地址 |
| `SENSENOVA_POOL_FALLBACK` | `sensenova-6.9-flash,glm-5.3,sensenova-6.8-flash,kimi-k3` | 模型兜底链，留空则只用一个模型 |
| `SENSENOVA_POOL_PER_MODEL` | `16` | 单模型最多试几个 Key |
| `SENSENOVA_POOL_MAX_ATTEMPTS` | `24` | 一次请求总尝试上限 |
| `SENSENOVA_POOL_WAIT_BUDGET_MS` | `90000` | 等冷却的总预算 |
| `SENSENOVA_POOL_MODEL_COOLDOWN_MS` | `10000` | 模型整体限流时的冷却 |
| `SENSENOVA_POOL_NET_BACKOFF_MS` | `1000` | 网络错误退避基数 |
| `SENSENOVA_POOL_NET_BACKOFF_MAX_MS` | `8000` | 单次退避上限 |
| `SENSENOVA_POOL_NET_BACKOFF_AFTER` | `2` | 连续几次网络错误后才开始退避 |
| `SENSENOVA_POOL_RACE_WIDTH` | `4` | 失败后并行抢几个 Key（1 关闭并行） |
| `SENSENOVA_POOL_RACE_AFTER` | `2` | 前面失败几次后开始并行抢 |
| `SENSENOVA_POOL_RACE_STAGGER_MS` | `150` | 并行请求之间错开多久发出 |
| `SENSENOVA_POOL_STRIP_REASONING` | 默认开；`0` 关闭 | 剥掉历史 assistant 消息里重放的 reasoning 字段，省 token 且避免模型反复重述旧分析 |
| `SENSENOVA_POOL_DATA_DIR` | `~/.dsh/sensenova-pool` | 数据目录 |

运维接口（仅本机）：

```sh
curl 127.0.0.1:8791/health                    # 池子概况
curl -H "Authorization: Bearer $(cat ~/.dsh/sensenova-pool/token.txt)" 127.0.0.1:8791/stats
curl -X POST -H "Authorization: Bearer $(cat ~/.dsh/sensenova-pool/token.txt)" 127.0.0.1:8791/pool/reload
```

## 安全

- Key 只存在本机数据目录，插件不上传、不写日志、不进 `state.json`。
- 日志和 `/stats` 里的 Key 只显示 sha256 前 12 位，无法还原。
- 网关只监听 `127.0.0.1`，请求需要 token；token 自动生成在数据目录，并同步进 DSH 凭据库。
- 仓库和 npm 包里不含任何 Key；`keys.txt`、`token.txt`、`state.json`、`gateway.log` 都在 `.gitignore` 里。

## 已知限制

- 原生面板需要主机带 dsh-go 桥接（手机本机引擎自带）；远程主机只有网关能力。
- 模型目录写在 `lib/index.js` 的 `providerProfile()` 里；上游新增模型时改那里再发布新版本。
- 只在 dsh-go 0.3.x + 商汤上游实测过。

## License

MIT
