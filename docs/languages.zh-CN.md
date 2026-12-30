# 语言与翻译

[English](languages.md) · 简体中文 · [开发文档](index.zh-CN.md)

CPM-o Desktop 内置六种界面语言：简体中文（`zh-CN`）、英语（`en`）、法语（`fr`）、俄语（`ru`）、日语（`ja`）和韩语（`ko`）。通过 JSON 语言包可以添加其他语言，无需重新构建应用或等待发版。

## 语言包存放位置

本地服务合并用户目录和随包目录的内容。语言代码相同时，用户目录中的文件优先。

| 位置 | 路径 |
| --- | --- |
| 用户目录 | macOS / Linux：`~/.cpm-harness/locales/<code>.json`；Windows：`%USERPROFILE%\.cpm-harness\locales\<code>.json`。若设置了 `CPMO_HOME`（旧名 `CPM_HARNESS_HOME`），则使用 `$CPMO_HOME/locales/<code>.json`。 |
| 随包目录（源码） | `apps/admin-web/public/locales/<code>.json` |
| 随包目录（构建或打包后） | `apps/admin-web/dist/locales/<code>.json`。Vite 构建时复制 public 目录，桌面安装包包含 `admin-web/dist`。 |

- 文件名去掉 `.json` 就是语言代码。代码须匹配 `[A-Za-z0-9][A-Za-z0-9_-]*`，不能与内置代码（`zh-CN`、`en`、`fr`、`ru`、`ja`、`ko`）重名。
- 每个文件不超过 2 MB。
- 每次请求都会重新读取文件。修改后刷新页面即可生效，无需重启。
- 界面忽略格式错误的文件。`GET /api/v1/i18n/locales` 将其标为不可用（`valid: false` 并附错误码），不会导致服务或页面崩溃。
- 服务提供两个只读接口：`GET /api/v1/i18n/locales` 返回元数据列表，`GET /api/v1/i18n/locales/<code>` 返回指定语言包。

## 文件格式

```json
{
  "native": "Português (Brasil)",
  "english": "Portuguese (Brazil)",
  "htmlLang": "pt-BR",
  "intl": "pt-BR",
  "messages": {
    "common": {
      "save": "Salvar",
      "savedVersion": "Salvo (versão v{0})"
    }
  },
  "config": {
    "namespaces": {
      "appearance": { "label": "Aparência", "description": "…" }
    },
    "fields": {
      "appearance.theme": { "label": "Estilo da interface", "help": "…" }
    }
  }
}
```

- `native` 是语言菜单中的显示名，`english` 是英文名。缺失或不是字符串时使用语言代码。
- `htmlLang` 和 `intl` 可选，省略时从语言代码推导。无效的 Intl 标签回退到 `en`。
- `messages` 必填，必须是与内置语言包嵌套结构一致的对象。普通文案直接写译文；内置语言包用函数生成的文案，改用含 `{0}`、`{1}` 等占位符的字符串模板，例如 `"Saved (version v{0})"`。参数从 0 开始编号，文本按原样替换对应占位符。
- 缺失的键、类型错误的值和额外的键都会被忽略。界面先回退到英语（`en`），再到简体中文（`zh-CN`）。无效值不会导致页面出错。
- `config` 可选，用于替换配置注册表的标签和帮助文字。结构沿用内置翻译的 `namespaces` 和 `fields`（键为 `namespace.fieldKey`）。缺失项先回退到英文翻译，再到服务端的中文原文。不提供 `config` 时，自定义语言使用英文配置翻译。
- 可自行添加 `description` 等元数据。程序会忽略未知的顶层键。

## 生成模板

在源码仓库中运行以下命令。脚本使用工作区的 `tsx`，不需要额外安装依赖。

```sh
pnpm i18n:template en --out pt-BR.json
```

- 位置参数指定模板的内置基础语言：`en`（默认）、`zh-CN`、`fr`、`ru`、`ja` 或 `ko`。
- 省略 `--out` 时，JSON 输出到标准输出。
- `--no-config` 会省略可选的 `config` 部分。
- 生成的文件已符合格式要求。修改 `native`、`english`，按需修改 `htmlLang` 和 `intl`，翻译各条文案并保留 `{0}` 等占位符。保存为 `<code>.json`（如 `pt-BR.json`），复制到 `~/.cpm-harness/locales/`。若需随应用分发，放入 `apps/admin-web/public/locales/`。

## 选择语言与自动匹配

- 有效的语言包以 `native` 名称出现在初始设置的语言菜单和「设置 › 外观 › 语言」中。可以直接选择，也可以用 `?lang=<code>`（例如 `?lang=pt-BR`）打开应用。偏好保存在 `localStorage` 的 `cpm-admin.locale` 中。
- 默认选择**跟随系统**。界面按顺序读取 `navigator.languages`（桌面版为系统语言列表），对每个语言标签依次尝试：
  1. 忽略大小写，精确匹配自定义语言代码（`pt-BR` 可匹配 `pt-BR`、`pt-br`、`pt_BR`）。
  2. 匹配主语言相同的自定义语言包。例如已安装 `pt-BR` 时，`pt-PT` 或 `pt` 可以选中这个 `pt-*` 语言包。
  3. 匹配内置语言（`zh-*` → `zh-CN`、`en`、`fr`、`ru`、`ja`、`ko`）。
  4. 全部未匹配时使用英语。
- 应用启动后异步加载语言包。如果加载结果改变了匹配项（例如系统语言为 `pt-PT`，首屏时尚未加载 `pt-BR`），界面会自动切换，并更新 `<html lang>`、antd 语言和所有文案。未安装自定义语言包时，行为与旧版相同。

## 限制

- **条件文案。** 内置翻译函数可能根据单复数、布尔值或空值选择不同文案。JSON 模板只能保存一个字符串，生成器只保留其中一个分支（通常为复数或真值分支），运行时只替换占位符。简单参数适合直接使用；涉及数量或布尔值时，建议采用通用表述。请手动检查复数形式（如 `{0} tool calls`）、可选后缀和数组拼接的列表。
- **组件库文案。** 自定义语言包不能翻译 antd 自带的日期选择器、分页、空状态等文案，这些内容回退到英文（`en_US`）。
- **服务端文案。** 与内置翻译一样，服务端返回的文字（如就绪检查详情）保留原语言。
- **工具提示词。** 语言包不翻译工具提示词。自定义语言使用内置英文版本。
- **模型和 ASR 语言。** 语言包仅翻译界面，不改变语音模型能听懂或说出的语言，也不改变语音转写能力。本地 ASR 模型只覆盖中文、英语、粤语、日语和韩语，其他语言需使用远程转写服务，口播能力仍取决于语音模型。参见[语音转写](asr.zh-CN.md)。

## 随包分发示例

以巴西葡萄牙语为例，在源码树和导出的公开树中，均将 `pt-BR.json` 放入 `apps/admin-web/public/locales/`。Web 构建时会复制到 `apps/admin-web/dist/locales/`。安装后，语言菜单会直接列出该语言；系统语言列表匹配 `pt-BR` 或其他 `pt-*` 标签时会自动选中。
