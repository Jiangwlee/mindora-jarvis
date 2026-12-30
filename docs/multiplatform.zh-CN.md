# 平台支持

[English](multiplatform.md) · 简体中文 · [开发文档](index.zh-CN.md)

| 目标平台 | 安装包 | 要求和限制 |
| --- | --- | --- |
| macOS · Apple 芯片 | `darwin-arm64` DMG | 主要桌面平台。应用内共享屏幕需要 macOS 15 或更高版本。 |
| macOS · Intel | `darwin-amd64` DMG | 在 Apple 芯片上交叉构建，使用 Rosetta 测试。不支持人脸识别。 |
| Linux · x86-64 | `linux-amd64` DEB 或便携压缩包 | 需要 WebKitGTK 4.1、glibc ≥ 2.34。透明桌宠窗口需要合成器。能否共享屏幕取决于 WebView。 |
| Windows · x64 | `windows-amd64` NSIS 安装程序 | 实验性支持。需要 WebView2。不支持以 Shell 脚本实现的动态工具。 |

桌面端将设置和数据保存在 `~/.cpm-harness`（Windows 为 `%USERPROFILE%\.cpm-harness`）。桌面壳在 macOS 上使用 WKWebView，在 Linux 上使用 WebKitGTK，在 Windows 上使用 WebView2。

在 macOS 上本地预览可用临时签名。Developer ID 签名和公证需要自备凭证。Linux 和 Windows 安装包未签名，请核对校验和。仅 macOS 支持自动安装更新，且需先配置更新源。

[构建说明](../desktop/README.md) · [第三方组件](../THIRD-PARTY.md) · [安装指南](user-guide.zh-CN.md)
