# 后台任务

通过打包示例验证后台分词和正则查找。使用 HTTP 服务加载模块 Worker。

```sh
pnpm example:workers
pnpm exec esbuild --servedir=.build-workers --serve=127.0.0.1:8000
```

打开 [localhost:8000](http://localhost:8000/)。页面会对 `Hello 42` 分词，把数字换成 `17`，检查旧结果已经失效，再撤销修改。开发者工具中应该能看到两个 Worker 都加载成功。

## 接入现有应用

[构建示例](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/build-workers.ts)会解析已安装的浏览器入口并输出三个 ESM 文件。将脚本复制到安装了 esbuild 和[编辑器构建包](../start/index.md)的项目，在那里执行 `node examples/build-workers.ts src/app.ts static`。

将 `regex.worker.js` 和 `text-index.worker.js` 与创建它们的模块放在同一目录。如果构建工具给文件名加了哈希，需要同步更新 Worker 地址。部署脚本时一起保留生成的许可目录。
