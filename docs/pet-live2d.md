# Live2D: add your own desktop pet

English · [简体中文](pet-live2d.zh-CN.md) · [Developer guide](index.md)

The built-in Nova and Orb work without Live2D. Obtain Cubism Core for Web and character assets under their respective licenses. The runtime and official characters are not bundled. See [third-party notices](../THIRD-PARTY.md). Paths below are relative to `apps/admin-web/public/pet/`.

1. **Runtime:** place Cubism Core for Web at `vendor/live2dcubismcore.min.js`.
2. **Assets:** put the model, textures, motions and other files in `role-packages/my-character/live2d/`. Keep the relative paths referenced by the model.
3. **Manifest:** save the following as `role-packages/my-character/manifest.json`. Add the same object to the `roles` array in [index.json](../apps/admin-web/public/pet/role-packages/index.json). Use the actual model filename.

```json
{
  "id": "my-character",
  "name": "My Character",
  "version": "1.0.0",
  "renderer": "live2d",
  "live2d": { "model": "live2d/my-character.model3.json", "scale": 1 }
}
```

Open `/pet` and select the character from the menu. Check [manifest validation](../apps/admin-web/src/pet/roles.ts) if it is missing. Verify redistribution rights for the runtime and assets before packaging. See [desktop pet windows](desktop-pet.md).
