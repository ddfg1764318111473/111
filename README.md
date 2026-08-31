# WebAgent · 浏览器端 AI Agent

一个**纯静态、零构建、零依赖**的浏览器端 AI Agent。上传文件后，AI 会在浏览器里替你完成**读取、搜索、分析、改写、出图**。整个项目就是一组静态文件，直接拖到 GitHub 开启 Pages 即可上线，别人打开网址就能用。

![WebAgent 截图](./docs/screenshot.png)

## 特点

- **纯前端**：文件解析、数据分析、JS 沙箱执行全部在浏览器本地完成，**文件不离开你的电脑**。
- **零构建**：不需要 `npm install`，不需要打包，不需要服务器。
- **内置 API**：已内置 `https://api.ltzy.top/v1` + 公益密钥，开箱即用。
- **工具调用**：支持 OpenAI-compatible function calling，可自动循环调用工具完成复杂任务。
- **文件工作台**：支持上传文件、拖拽、粘贴图片、授权本地文件夹（Chrome/Edge）。
- **数据分析**：CSV / Excel 自动解析，JS 沙箱执行统计、清洗、转换。
- **可视化**：ECharts 折线、柱状、饼图、散点图。
- **完全本地化依赖**：所有库（marked、DOMPurify、highlight.js、ECharts、SheetJS）都已下载到 `vendor/`，不依赖 CDN。

## 上传到 GitHub 就能用（两种方式）

### 方式 A：最简单，不用命令行（推荐）

1. 在 GitHub 新建一个公开仓库，例如 `my-web-agent`。
2. 进入仓库网页，把本文件夹里的**所有文件和子文件夹**（`index.html`、`css/`、`js/`、`vendor/`、`.nojekyll`）拖拽上传到仓库根目录。
3. 点仓库 **Settings → Pages**。
4. Source 选择 **Deploy from a branch → main → /(root)**，保存。
5. 等 1-2 分钟，GitHub 会给你一个类似 `https://你的用户名.github.io/my-web-agent/` 的网址。

### 方式 B：用 Git 命令行推送

```bash
cd web-agent
git init
git add .
git commit -m "init web-agent"
git remote add origin https://github.com/你的用户名/my-web-agent.git
git push -u origin main
```

然后到仓库 **Settings → Pages**，按方式 A 第 3-5 步开启。

### 方式 C：GitHub Actions 自动部署（可选）

仓库里已经包含 `.github/workflows/deploy.yml`，如果你想用 Actions 部署：

1. 上传代码后，进入 **Settings → Pages**。
2. Source 选择 **GitHub Actions**。
3. 它会自动使用仓库里的 workflow 部署。

> 小提示：方式 A 的 "Deploy from a branch" 已经足够，不需要 Actions。

## 文件结构

```
web-agent/
├── index.html                 # 主页面
├── css/style.css              # 样式
├── js/
│   ├── tools.js               # 文件工作台 + 工具定义/执行
│   ├── agent.js               # Agent 循环 + 流式 API 调用
│   └── ui.js                  # 界面逻辑
├── vendor/                    # 全部本地化依赖
│   ├── marked.min.js
│   ├── purify.min.js
│   ├── highlight.min.js
│   ├── hljs.github-dark.css
│   ├── echarts.min.js
│   └── xlsx.full.min.js
├── .github/workflows/deploy.yml   # 可选 Actions 部署
├── .nojekyll                  # 禁用 Jekyll 处理
└── README.md
```

## 内置工具

| 工具 | 作用 |
|---|---|
| `list_files` | 列出工作台文件 |
| `read_file` | 读取文本 / CSV / Excel 工作表 |
| `search_files` | 在多个文件中正则搜索 |
| `write_file` | 在工作台生成文件（可下载） |
| `download_file` | 触发浏览器下载 |
| `delete_file` | 删除工作台文件 |
| `run_javascript` | 在 Web Worker 沙箱中执行 JS 做数据分析 |
| `render_chart` | 用 ECharts 渲染图表 |
| `fetch_url` | 抓取网页（受浏览器 CORS 限制） |
| `get_current_time` | 获取当前时间 |

## 使用示例

上传 `sales.csv` 后，你可以输入：

> 用 JS 计算各地区销售额和毛利率，然后画一张各地区销售额柱状图。

Agent 会自动：
1. 调用 `list_files` 确认文件存在
2. 调用 `run_javascript` 读取表格并统计
3. 调用 `render_chart` 渲染柱状图
4. 给出文字分析结论

## 注意事项与限制

### API Key 会暴露

这是**纯前端页面**，任何打开网页的人都能在源码里看到 API Key。本项目内置的是公益中转密钥，额度/稳定性由上游决定；如果你要用于正式场景，请：

- 只在受控环境（个人、小团队、内网）使用，或
- 自行部署一个后端代理来隐藏密钥（Cloudflare Worker、Vercel、自己的服务器）。

### 跨域（CORS）

- **调用 LLM API**：本项目已内置的 `https://api.ltzy.top/v1` 返回 `access-control-allow-origin: *`，可直接在浏览器调用。
- **抓取网页（fetch_url）**：受浏览器安全策略限制，默认只能抓取允许跨域的网站。可在设置里填入自建 CORS 代理。
- **本地 Ollama**：需要在 Ollama 启动时设置 `OLLAMA_ORIGINS=*`。

### 沙箱安全

`run_javascript` 在独立的 Web Worker 中运行，**没有 DOM、没有网络请求能力**（Worker 内的 `fetch`、`XMLHttpRequest`、`WebSocket` 已被屏蔽），只能做纯计算。Worker 有 10 秒超时保护，死循环会被强制终止。

### 浏览器要求

- 现代浏览器（Chrome、Edge、Firefox、Safari 最新版）均可。
- "授权文件夹" 功能需要 Chrome/Edge 的 File System Access API。
- 文件完全通过浏览器处理，**不会上传到任何服务器**（API 只接收对话文本/请求）。

## 自定义 API

点击右上角 **⚙ 设置**，可修改：

- API Base URL（OpenAI 兼容接口）
- API Key
- 模型名称
- 温度、最大输出 token、最大工具轮数
- CORS 代理地址

## 许可证

MIT License。可自由使用、修改、分发。
