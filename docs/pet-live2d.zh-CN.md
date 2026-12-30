# Live2D：自备桌宠角色

[English](pet-live2d.md) · 简体中文 · [开发文档](index.zh-CN.md)

内置的 Nova 和 Orb 不需要 Live2D。请按各自许可取得 Cubism Core for Web 和角色素材。应用不包含运行时或官方角色，详见[第三方声明](../THIRD-PARTY.md)。以下路径相对于 `apps/admin-web/public/pet/`。

1. **运行时**：将 Web 版脚本放在 `vendor/live2dcubismcore.min.js`。
2. **素材**：把模型、纹理、动作等文件放入 `role-packages/my-character/live2d/`，保留模型引用的相对路径。
3. **清单**：将以下内容保存为 `role-packages/my-character/manifest.json`，并将同一对象加入 [index.json](../apps/admin-web/public/pet/role-packages/index.json) 的 `roles` 数组。文件名与实际模型保持一致。

```json
{
  "id": "my-character",
  "name": "My Character",
  "version": "1.0.0",
  "renderer": "live2d",
  "live2d": { "model": "live2d/my-character.model3.json", "scale": 1 }
}
```

打开 `/pet` 预览，在菜单中切换角色。找不到角色时，检查[清单校验逻辑](../apps/admin-web/src/pet/roles.ts)。打包前核对运行时和素材的再分发许可。另见[桌宠窗口](desktop-pet.zh-CN.md)。
