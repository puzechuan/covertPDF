# 万能工具箱（Cloudflare Worker）

基于 Cloudflare Workers 的万能工具箱：Word 转 PDF、PDF 合并、图片合并在浏览器内完成（文件不上传），PDF 标注编辑同样在浏览器内完成；另有发票识别报销单、数字转汉字大写等工具。PDF / Word / 发票文件本身不写数据库、不落盘；用户账号信息保存在云服务数据库中。

## 页面

| 页面 | 说明 |
| --- | --- |
| `/` | 主页面（`public/index.html`），选择各项工具 |
| `/merge-pdf.html` | 多文件合并页面 |
| `/edit-pdf.html` | 在线编辑页面 |
| `/merge-image.html` | 图片合并页面（多图拼成一张 PNG） |
| `/invoice-reimbursement.html` | 发票识别生成报销单页面 |
| `/number-to-chinese.html` | 数字转汉字大写（人民币金额大写 / 纯数字大写，纯前端） |
| `/word-to-pdf.html` | Word 转 PDF 页面 |
| `/init` | 首次初始化管理员（在该页注册的账号成为管理员，仅一次） |
| `/login` | 用户名密码登录 / 注册（注册需图片验证码） |
| `/admin` | 用户管理：注册开关与已注册用户列表 |

各页面导出时都会弹出系统「另存为」窗口（Chrome / Edge 等支持 File System Access API 的浏览器），可直接在资源管理器里选择保存位置并修改文件名；取消则不会生成文件。Safari / Firefox 等不支持该 API 的浏览器会回退到普通下载，使用带时间戳的默认文件名。

## 功能

### Word 转 PDF（`/word-to-pdf.html`）

- 拖拽或点击选择 `.docx`，页面尺寸与页边距沿用文档自身的设置（A4 / Letter / 横向都可）
- **完全在浏览器内转换**，四步链路：`docx-preview` 把 docx 渲染成 HTML 版式 → 按页边距计算可排版区域 → `html2canvas` 把每页栅格化 → `pdf-lib` 合成 PDF
- 中文无需额外字体文件：文字由浏览器渲染成像素，不会出现缺字或方框
- 自动分页：按文档的页边距算出每页正文高度，再在「不横切文字行 / 表格行 / 图片」的位置下刀，页与页之间不会重复或漏行
- 页眉、页脚在文档中只出现一次，转换时单独截图并逐页贴回，所以每页都有页眉页脚
- 长文档分块截图（每次最多 3 页），避免超大画布导致浏览器崩溃；边转边显示进度
- 输出质量可选：标准（约 144 DPI）/ 高清（约 192 DPI，默认）/ 超清（约 288 DPI）
- 旧版 `.doc`、加了打开密码的文档会给出明确提示，不会静默失败

> 说明：PDF 由页面图片合成，**文字不可复制、不可搜索**，可选中文字的需求需要服务端排版引擎（LibreOffice 等），本项目不采用。极复杂的分栏、竖排、公式排版可能有细微差异。

### PDF 合并（`/merge-pdf.html`）

- 网页端拖拽/多选添加，可调顺序、可移除
- **可按页挑选**：点文件名前的 `▸` 展开该文件，逐页勾选要合并的页面（默认全选）；面板内还有「全选 / 全不选 / 反选」以及按范围批量选择（`1-3,5`）
- 添加后自动读取每个文件的页数，行内显示「共 N 页 · 已选 M 页」，底部汇总总页数
- **完全在浏览器内用 `pdf-lib` 合并**：文件不经过网络上传，服务器不参与
- 因此不受 Workers 请求体（100 MB）、内存（128 MB）与并发限制，文件大小与个数只取决于本机内存
- 逐文件读取、按选中页复制，合并过程显示进度；损坏文件、加密 PDF、空文件都会给出明确提示
- 合并结果走系统「另存为」窗口直接落盘，失败时回退到普通下载

> 范围输入框支持 `1-3,5`、`1~3`、全角数字与中文逗号；越界或格式错误会在面板内标红提示，且不会覆盖已选页。

### PDF 编辑（`/edit-pdf.html`）

- 浏览器内打开 PDF，逐页渲染，支持缩放与页面导航；打开方式支持拖拽、右上角「打开 PDF」以及**双击页面空白处**
- 已打开文档后双击画布不会触发选择框，避免标注时误触覆盖当前文件
- **改字**：点击 PDF 原有文字，预填原文后输入新内容替换（逐字/词粒度，自动采样背景色遮盖）
- 标注工具：自由画笔、高亮、矩形框、文字（支持中文）、橡皮擦
- 每个页面独立撤销与清空，支持删除页面
- **打印**：顶栏「打印」或 `Ctrl/Cmd + P`，按约 150 DPI 把整份文档（含标注）渲染成图片后交给系统打印对话框；纸张尺寸取自第一页，也可在打印机里选「另存为 PDF」
- **水印（默认关闭）**：工具栏「水印」可开启，自定义文字、不透明度与角度，平铺叠加在预览、打印和导出上；不开启则完全不加。开启后导出会让每一页都栅格化（文字不再可选），关闭时仍按原样复制未修改页面
- 导出时**没有修改的页面直接复制原 PDF 页面**（保留矢量文字）；有修改的页面合成到页面中
- 全程在浏览器内处理，文件不上传到服务器
- 不限制文件大小与页数：超过 150 MB 或 300 页时先弹一次确认提醒，确认后照常打开
- 缩略图按需渲染：首屏立刻出图，其余在后台逐张补齐，大文档打开不再卡住

> 说明：PDF 内的文字不是可编辑对象，改字只能“遮盖原文字 + 重绘新文字”。带修改的页面会以约 144 DPI 合成，导出后该页文字不再可选中；未修改的页面不受影响。扫描件没有文字层，需先 OCR 才能改字。

### 图片合并（`/merge-image.html`）

- 拖入 / 多选 / 直接 `Ctrl+V` 粘贴图片（PNG、JPEG、WebP、GIF、BMP），全部在浏览器内解码，文件不上传
- 添加后默认按**竖排拼接**：统一到最宽那张的宽度，按列表顺序自上而下排列；也可一键改「横排」
- 预览页可直接**拖动图片**（方向键微调 1px，Shift 加速到 10px）、拖右下角手柄等比缩放，或用工具栏滑块按原始尺寸百分比缩放
- **文字**：工具栏「文字」工具后在画布上（图片上也行）点一下即可就地输入，回车确认、Esc 取消；字号（6–400px）与颜色在工具栏左侧设定，新建时沿用
- 双击文字层可直接改内容（原文会先选中，输入即替换）；文字与图片共用图层列表，层级可上下调（文字压图或图压文字都行）
- 支持层级调整（上移 / 下移）、删除单张、按 Delete 删除选中、清空重来
- 画布两种模式：**自适应**（跟随图片范围自动伸缩）与**固定尺寸**（导出时按指定宽高等比裁切，画布外的部分预览里也看得见）
- 背景可选**白色**或**透明**（透明时预览为棋盘格）
- 导出统一用 `canvas.toBlob` 输出 **PNG**：有保存对话框的浏览器可自选位置与文件名，否则回退到普通下载
- 单边超过 16384px 或总面积超过 8000 万像素时直接提示，不会把浏览器画布撑爆

> 说明：合并结果是一张位图 PNG，文字同样被画进像素（导出后不再可编辑）；画布按像素计算，原始分辨率导出（1:1），缩放只影响预览显示。

### 数字转汉字大写（`/number-to-chinese.html`）

- 输入数字即时转换，两种模式：「金额大写」（元角分，如 `12345.67` → 壹万贰仟叁佰肆拾伍元陆角柒分）与「纯数字大写」（小数点读作「点」）
- 支持负数、最多 15 位整数 + 2 位小数；自动忽略千分位逗号/空格、全角句号当小数点、去掉末尾的「元/块」
- 整数部分用 `BigInt` 按四位一节（万、亿、兆）换算，避免大数精度丢失
- 一键复制结果（`navigator.clipboard`，不支持时回退 `execCommand`），附示例数值快捷按钮与清空按钮
- 与源站 `daxie.zetai.site` 的转换结果逐条比对一致；纯前端计算，输入内容不上传

### 发票识别报销单（`/invoice-reimbursement.html`）

- 上传发票 PDF（电子发票 / 数电票）或 JPG / PNG 截图，可多选、可 `Ctrl+V` 粘贴；文件全程留在浏览器，不上传服务器
- 支持单票与**多票识别**：一个 PDF 内合并了多张发票（多页）时，逐页识别并自动拆成多张发票卡片（每页独立文本层/OCR；无发票页头的续页并入上一张）；单票 PDF、图片仍按一张识别
- PDF **优先读取文本层**精确提取字段（加载本地 CMap / 标准字体，可正确解码铁路电子客票等 CID 字体中文）；扫描件、图片则走**内置 Tesseract.js 中文 OCR**（语言包与 wasm 均在 `public/vendor/tesseract/`，无运行时 CDN 依赖）
- 高铁票 / 铁路电子客票专项识别：报销内容统一为「差旅-高铁票」，日期优先取「开票日期」，金额取票价
- 数电票 / 电子发票（普通发票）优化：项目名称被换行拆开时自动拼接（如「客运服…务费」→「客运服务费」）、折扣/负数明细自动去重；金额只取价税合计小写或 ¥ 金额，不会把长发票号码误当金额
- 自动解析开票日期、项目/服务名称、价税合计金额、销售方等，映射为报销单明细行；每个文件下方都能直接改识别结果，也能勾选是否纳入
- 同类发票自动合并为一行：报销内容相同（如多张打车票、多张高铁票）的发票金额相加、单据张数累加，日期取该类最新开票日期
- 报销单明细区默认保留 4 行：生成结果不足 4 行时自动补空行（页面、PDF、Word 导出与打印均保留 4 行）；报销单表格逐格可编辑，支持手动增删行；自动生成合计与人民币大写（金额拆成「百十万千百十元角分」九格）
- 备注栏整单合并为一格，由用户填写（不从发票自动带出）；报销人签章可直接填写；报销单日期自动取所选发票中最新的开票日期
- **严格匹配报销单模板**（`public/templates/reimbursement-template.docx`）：Word 导出直接用该 docx 为底稿，在浏览器内通过 JSZip 替换占位符、克隆明细行填充单元格，模板的字体、字号、列宽、行高、边框、合并单元格、双下划线标题、竖排“附件 张”、复核/出纳/制表落款、“发票粘贴处”全部原样保留；PDF 与打印按模板的 twips 尺寸和边框规格逐项还原 A4 版式
- 导出两种格式：**PDF**（A4 版式栅格化合成，支持多页）与 **Word .docx**（模板原样填充，可在 Word 里继续编辑）；也可直接打印
- 识别结果仅作参考，OCR 对版式复杂或字迹模糊的发票可能有偏差，请逐项核对后导出

### 用户系统（Cloudflare D1）

所有功能（首页、Word 转 PDF、PDF 合并、PDF 编辑、图片合并、发票识别报销单、数字转大写、用户管理）都需要登录后才能使用。页面加载时会自动检查：未初始化则跳转 `/init`，未登录则跳转 `/login`。除 `/login`、`/init`、favicon 与 `/auth/*` 外，**所有静态资源（页面、`/vendor/` 库、`/templates/` 模板）都由 Worker 先校验登录 Cookie 再转发给 assets**：未登录访问页面返回 302 跳转 `/login`，直接下载文件（如 `/templates/reimbursement-template.docx`）返回 401，避免绕过登录盗刷流量；受保护资源响应带 `Cache-Control: private` 私有缓存头。保留的 `/merge` 接口同样在服务端校验登录态，未登录返回 401。

- `/init`：首次访问时创建管理员账号（用户名 + 密码，只能初始化一次）。初始化完成后该页面关闭。
- `/login`：所有用户统一使用用户名 + 密码登录；注册时额外需要图片验证码。不发送邮件。
- `/admin`：管理员可一键关闭 / 开启「允许用户注册」，并查看已注册用户。关闭后登录页不再显示「注册」标签（只剩登录表单，按钮下方提示「当前系统管理员已经关闭注册，可登录原有账号」），只有新用户受影响，**已注册用户仍可正常登录，账号数据不受影响**。
- 首页、Word 转 PDF 页、合并页、编辑页右上角有当前用户头像菜单：普通用户可修改密码、退出登录；管理员额外有「管理中心」入口。
- 登录、注册、初始化成功后默认跳转首页；管理员需要进入管理页时从头像菜单打开「管理中心」。

用户数据保存在 Cloudflare D1 数据库 `covertpdf-db`（Worker binding 名为 `DB`），表结构见根目录的 `init_covertpdf_db.sql`：

| 表 | 用途 |
| --- | --- |
| `users` | 用户名（`username`）、密码哈希（`password_hash`）、角色（admin / user）、注册时间 |
| `captchas` | 图片验证码 token、答案，5 分钟有效，使用后置为已用 |
| `sessions` | 登录会话 token，7 天有效，通过 HttpOnly Cookie 传递 |
| `settings` | `registration_enabled` 注册开关与 `initialized` 初始化状态 |

验证码由 Worker 生成 SVG 图片（带字符旋转与干扰线），无需邮件服务或第三方密钥。点击图片可更换一张。

管理员注册额外需要验证密钥：`wrangler.toml` 的 `[vars].ADMIN_REGISTER_KEY_HASH` 保存密钥的 SHA-256，`/init` 页面输入的密钥经 SHA-256 后与该值比对，错误则拒绝初始化。

**数据库初始化**：无需手动导入。Worker 首次收到 `/auth/*` 或 `/merge` 请求时会自动执行 `init_covertpdf_db.sql` 中的建表语句（`CREATE TABLE IF NOT EXISTS`，同一 isolate 内只执行一次），表结构会自动创建。

`init_covertpdf_db.sql` 仍保留为唯一的 schema 源文件，Worker 通过文本模块直接引用；如需在本地或远端手动初始化，也可以执行：

```bash
npx wrangler d1 execute covertpdf-db --local  --file=./init_covertpdf_db.sql
npx wrangler d1 execute covertpdf-db --remote --file=./init_covertpdf_db.sql
```

## 快速开始

```bash
npm install
npm run dev        # 本地开发，默认 http://localhost:8787
```

浏览器打开 `http://localhost:8787` 进入主页面。

部署到 Cloudflare：

```bash
npm run deploy
```

> 首次部署会提示登录 Cloudflare 账号。如需指定账号或项目名，先执行 `npx wrangler login`，或在 `wrangler.toml` 中修改 `name`。

## API

### `GET /`、`/merge-pdf.html`、`/edit-pdf.html`、`/word-to-pdf.html`

由 `public/` 下的静态资源提供；因 `[assets] run_worker_first = true` 且绑定了 `ASSETS`，Worker 会先校验登录态再经 `env.ASSETS.fetch` 返回（未登录页面跳 `/login`、文件返回 401）。`/vendor/`、`/templates/` 资源同样受保护；仅 `/login`、`/init`、favicon、`/auth/*`、`/health` 公开。

### `POST /merge`（可选，网页端已不使用）

网页端合并已改为浏览器本地完成，此接口保留给脚本 / 第三方调用，需带登录 Cookie，并受 Workers 请求体与内存限制。请求：`multipart/form-data`，文件字段名为 `files`，可重复提交多个文件；合并顺序即表单中的字段顺序。

```bash
curl -X POST http://localhost:8787/merge \
  -F "files=@a.pdf" \
  -F "files=@b.pdf" \
  -o merged.pdf
```

成功响应：`200`，`Content-Type: application/pdf`，`Content-Disposition: attachment; filename="merged-<时间戳>.pdf"`，`X-Merged-Pages: <总页数>`。

失败响应：JSON，形如 `{ "error": "具体原因" }`，状态码 `400` / `405` / `500`。

### 用户系统 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/auth/captcha` | 返回 `{ token, svg }`，生成图片验证码 |
| `POST` | `/auth/init` | `{ username, password, adminKey }`，首次创建管理员账号（需注册验证密钥） |
| `POST` | `/auth/register` | `{ username, password, captchaToken, captchaCode }`，注册普通用户 |
| `POST` | `/auth/login` | `{ username, password }`，用户名密码登录 |
| `POST` | `/auth/change-password` | `{ currentPassword, newPassword }`，修改当前用户密码 |
| `POST` | `/auth/logout` | 退出登录并清除会话 |
| `GET` | `/auth/me` | 返回当前登录用户，未登录返回 `{ user: null }` |
| `GET` | `/auth/settings` | 返回 `{ registrationEnabled, initialized }` |
| `GET` | `/admin/users` | 管理员获取用户列表 |
| `POST` | `/admin/registration` | 管理员设置 `{ enabled }` 注册开关 |

### `GET /health`

健康检查，返回 `{ "ok": true, "service": "covert-pdf", "db": true }`。

## 限制

网页端（`/word-to-pdf.html`、`/merge-pdf.html` 与 `/edit-pdf.html`）都在浏览器内完成，**文件大小与数量不再有服务器侧上限**，实际可处理的规模取决于本机内存与浏览器能力。合并时总量超过 300 MB、编辑时文件超过 150 MB 或页数超过 300 页，会先弹一次确认提醒，确认后照常处理；Word 转 PDF 单文件上限 60 MB。

下表是仍然存在的限制，以及保留的服务端 `/merge` API 的旧上限：

| 项目 | 上限 |
| --- | --- |
| 合并（网页端，本地） | 无固定上限，受本机内存约束（>300 MB 先提醒） |
| 编辑（网页端，本地） | 无固定上限，受本机内存约束（>150 MB 或 >300 页先提醒） |
| `/merge` API：单次文件数 | 30 个 |
| `/merge` API：单文件大小 | 40 MB |
| `/merge` API：单次总大小 | 60 MB |

`/merge` 接口保留是为了兼容脚本化调用，网页端已不再使用它；其限制源于 Cloudflare Workers 免费版的请求体（100 MB）与内存（128 MB）。加密 PDF 在任何路径下都需要先解除密码。

## 目录结构

```
src/index.js                 Worker 入口：/merge、用户系统 API、/health、校验与合并
public/index.html            主页面（内联 CSS/JS）
public/word-to-pdf.html      Word 转 PDF 页面（内联 CSS/JS）
public/merge-pdf.html        合并页面（内联 CSS/JS）
public/edit-pdf.html         编辑页面（内联 CSS/JS）
public/merge-image.html      图片合并页面（内联 CSS/JS，纯浏览器输出 PNG）
public/invoice-reimbursement.html 发票识别报销单页面（内联 CSS/JS，本地 OCR + PDF/DOCX 导出）
public/templates/reimbursement-template.docx 报销单空白模板（由用户模板清洗而来，保留全部格式与占位符）
public/number-to-chinese.html 数字转汉字大写页面（内联 CSS/JS，纯前端）
public/login.html            登录 / 注册页面
public/init.html             首次初始化管理员页面（路由 /init）
public/admin.html            用户管理页面
public/user-menu.js          首页 / 合并页 / 编辑页 / 图片合并页的右上角用户菜单与改密弹窗
public/vendor/               pdf.js / pdf-lib / docx-preview / html2canvas / jszip / tesseract.js（含中文语言包）及字体资源（由 npm 包复制，无 CDN 依赖）
init_covertpdf_db.sql        D1 初始化脚本（唯一的建表 SQL）
public/favicon.svg           SVG 图标
public/favicon.ico           ICO 图标（16px / 32px）
wrangler.toml                Worker 配置（assets.directory = "./public/"）
```

## 构建检查

```bash
npm run build   # dry-run 打包到 dist/，确认无打包错误
```
