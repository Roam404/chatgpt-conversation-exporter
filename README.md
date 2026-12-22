# ChatGPT Conversation Exporter

[简体中文](#简体中文) · [English](#english)

## 简体中文

ChatGPT Conversation Exporter 是一款独立的 Chrome 和 Edge 扩展，可将当前 ChatGPT 对话保存为 HTML 或 Markdown 文件。

### 功能

- **导出 HTML**。保存已加载的对话正文、代码、表格和公式。嵌入可取得的样式、图片和字体，便于离线阅读。
- **导出 Markdown**。直接读取已保存的对话，无需滚动页面。支持列表、引用、代码块、表格和 LaTeX 公式，适合整理笔记。
- **打印离线 HTML**。打开导出文件后可用浏览器打印或另存为 PDF。正文可搜索、可复制，打印时优先使用浅色样式。

### 安装

1. 从[最新发布页](https://github.com/Roam404/chatgpt-conversation-exporter/releases/latest)下载名称以 `chatgpt-conversation-exporter-` 开头的 ZIP 并解压。
2. 打开 `chrome://extensions/` 或 `edge://extensions/`，启用「开发者模式」。
3. 选择「加载已解压的扩展程序」，选中包含 `manifest.json` 的目录。
4. 扩展每天自动检查一次 GitHub 正式版，也可点击「检查更新」。有新版时点击下载 ZIP，解压覆盖原扩展目录，在扩展管理页点击「重新加载」，再刷新 ChatGPT 对话页。

### 使用

打开一段 ChatGPT 对话，等回复生成结束，再点击扩展图标。保持对话标签页在前台，直到导出完成。

- 「轮次」留空导出全部，也可输入 `1, 3-5`。每次用户提问及其后续回答算一轮，从 1 开始，重复范围自动合并，按原顺序保存。勾选「仅导出 ChatGPT 回答」可省略提问。
- 两种格式都会先核对消息顺序，再筛选轮次。关闭弹窗后，可在对话页右上角查看已确认的消息数或点击「取消导出」。正在处理的归档可能需要一点时间才能停止。
- 点击「导出 HTML」，从浏览器下载记录打开文件。导出多轮时，点击右下角「目录」可按提问跳转。仅导出回答时目录只显示原轮次编号。打印时自动隐藏目录。
- 点击「导出 Markdown」，下载单个 Markdown 文件。
- 如需 PDF，在浏览器里打开导出的 HTML，按 `Ctrl+P` 或 `⌘+P`，选择「另存为 PDF」。

### 已知限制

- 导出范围取决于 ChatGPT 正在显示的对话分支。历史消息加载失败、页面结构发生变化或切换对话时，扩展会提示。
- 离线 HTML 保留页面快照。需要原站脚本的交互、部分嵌入页面和受限资源可能无法保留。可读取的 Canvas 以静态图保存，资源问题在扩展中提示。
- Markdown 会将部分交互组件转为静态文字。图表、工具输出和附件可能无法完整保留。图片链接可能需要联网或登录，公式显示取决于阅读器。需要保留原网页排版时，建议选择 HTML。

## English

ChatGPT Conversation Exporter is an independent Chrome and Edge extension that saves the current ChatGPT conversation as HTML or Markdown.

### Features

- **Export HTML** with loaded conversation text, code, tables, and equations. Available styles, images, and fonts are embedded for offline reading.
- **Export Markdown** from saved conversations without scrolling. Keep lists, quotes, code blocks, tables, and LaTeX equations for editing and note-taking.
- **Print the offline HTML** from your browser or save it as a PDF. Text remains searchable and selectable, and the print layout uses light styles where available.

### Install

1. Download the ZIP named `chatgpt-conversation-exporter-…` from the [latest release](https://github.com/Roam404/chatgpt-conversation-exporter/releases/latest) and extract it.
2. Open `chrome://extensions/` or `edge://extensions/` and enable **Developer mode**.
3. Choose **Load unpacked** and select the folder containing `manifest.json`.
4. The extension checks GitHub Releases daily. Click **检查更新** to check manually. When a newer version is available, download the ZIP, extract it over the existing extension folder, reload the extension and refresh the ChatGPT tab.

### Use

Open a ChatGPT conversation, wait for the reply to finish, and click the extension icon. Keep the conversation tab in the foreground until the export completes.

- Leave **轮次** blank for all rounds or enter a selection such as `1, 3-5`. Each user prompt starts a round, numbered from 1. Overlaps are merged in conversation order. Select **仅导出 ChatGPT 回答** for replies only.
- Both formats check message order before filtering rounds. Close the popup to see the confirmed message count or click **取消导出** (Cancel export) at the top right of the conversation. An archive already in progress may take a moment to stop.
- Choose **导出 HTML** (Export HTML) and open the file from the browser downloads. For multiple rounds, use **目录** (Contents) at the bottom right to jump by prompt. Replies-only exports show original round numbers without prompts. The menu is hidden in print.
- Choose **导出 Markdown** (Export Markdown) to download a single Markdown file.
- For a PDF, open the exported HTML in your browser, press `Ctrl+P` or `⌘+P`, and choose **Save as PDF**.

### Known limitations

- The export follows the active branch displayed by ChatGPT. The extension reports loading failures, incompatible page layouts, and conversation switches.
- Offline HTML is a snapshot. Site-script interactivity, some frames, and restricted assets may be unavailable. Readable canvas content is saved as still images. Resource warnings appear in the extension.
- Some interactive elements become static text in Markdown. Charts, tool output, and attachments may be incomplete. Image links may require internet access or sign-in. Formula rendering depends on your reader. Choose HTML to preserve more of the page layout.

## License and credits · 许可证与致谢

- Project code uses the [MIT License](LICENSE). 项目代码使用 MIT 许可证。
- The bundled WOFF2 fonts come from the [KaTeX 0.16.47 release](https://github.com/KaTeX/KaTeX/releases/tag/v0.16.47). Their original copyright and license notice is retained in [vendor/katex-woff2.json](vendor/katex-woff2.json) and in exports using the bundled fonts. 内置字体来自 KaTeX 0.16.47，原版权和许可证随字体包及使用这些字体的导出文件保留。
